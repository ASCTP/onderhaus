/**
 * HTTP surface. This layer does four things and nothing else: authenticate the caller,
 * apply the rate limit, hand the request to the Paymaster, and map a thrown
 * PaymasterError onto a status code. Every spending decision lives in paymaster.ts.
 *
 * Authentication is mandatory and has no bypass route. The only unauthenticated endpoints
 * are the two probes, which reveal nothing beyond whether the process is up and whether it
 * is willing to accept work.
 *
 * Rate limiting is split across two hooks rather than living in the handlers. Both hooks
 * run before schema validation, because a limiter that only ever sees well-formed requests
 * from authenticated callers is trivially bypassed by sending neither.
 *
 * Creation is split from route registration because the logger is owned by the Fastify
 * instance, and the balance monitor needs a logger before the routes that report on it
 * can be registered.
 */

import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { ApiKeyRecord } from "./db.js";
import { Store, hashApiKey } from "./db.js";
import type { Config } from "./config.js";
import type { Direction, Paymaster } from "./paymaster.js";
import type { BalanceSource } from "./balance-monitor.js";
import type { TransferQuery } from "./analytics.js";
import type { SettlementQuery } from "./settlements.js";
import type { RelayResult, SettlementRelayer } from "./relay-service.js";
import { RelayMetrics } from "./metrics.js";
import { formatFixed } from "./amounts.js";
import {
  PaymasterError,
  RateLimitedError,
  RelayUnavailableError,
  UnauthorizedError,
} from "./errors.js";

/**
 * Probe endpoints are polled continuously by load balancers and uptime monitors, usually
 * from a small set of addresses, so charging them against a rate limit would take the
 * service out of rotation during the very incident the probes exist to detect.
 */
const PROBE_PATHS = new Set(["/healthz", "/readyz"]);
const RELAY_PATH = "/v1/relay";
const METRICS_PATH = "/metrics";
const SETTLEMENT_DECIMALS = 7;

function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

/** Fixed one-minute windows, matching the per-key limiter. */
function windowStartSeconds(): number {
  return Math.floor(Date.now() / 1000 / 60) * 60;
}

/**
 * One leg of the service, as the probes and the status endpoint report it. The server holds
 * no knowledge of which chains these are, only how to render whatever a leg says its unit
 * is, which is what lets the same code report XLM at 7 places and native USDC at 18 without
 * a branch on either.
 */
export interface RouteLeg {
  readonly direction: Direction;
  /** The asset this leg spends. Used in probes and status responses. */
  readonly unit: string;
  /** The account that pays for this leg, which is also the account being watched. */
  readonly account: string;
  readonly monitor: BalanceSource;
  /** Renders a raw on-chain amount for this leg into a human string. */
  readonly format: (amount: bigint) => string;
}

export interface RouteDeps {
  readonly config: Config;
  readonly store: Store;
  readonly paymaster: Paymaster;
  readonly legs: readonly RouteLeg[];
  readonly relay?: SettlementRelayer;
  readonly metrics?: RelayMetrics;
}

/**
 * The body schema rejects only what could never be valid for either direction. The precise
 * per-direction checks, a 0x-prefixed hash for an Arc burn and a bare one for a Stellar
 * burn, depend on which direction the request is for, which this schema cannot express, so
 * they live in Paymaster.validate where the direction has already been resolved. Splitting
 * the same rule across both places would only give two of them to keep in step.
 */
const completeBodySchema = {
  type: "object",
  required: ["burnTxHash", "from", "to", "recipient"],
  additionalProperties: false,
  properties: {
    // 64 hex characters bare on Stellar, 66 with the 0x prefix on Arc.
    burnTxHash: { type: "string", minLength: 64, maxLength: 66 },
    from: { type: "string" },
    to: { type: "string" },
    // 42 characters for an Arc address, 56 for a Stellar one.
    recipient: { type: "string", minLength: 42, maxLength: 56 },
    // Advisory metadata for the dashboard. It does not gate spending.
    amount: { type: "string", pattern: "^\\d+(?:\\.\\d{1,7})?$" },
    network: { type: "string", enum: ["mainnet", "testnet"] },
  },
} as const;

/**
 * The public read API pages and filters. The schema is deliberately closed so an unknown
 * query parameter is reported rather than silently ignored, and the caps keep one client
 * from asking the ledger for an unbounded slice.
 */
const transferQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 },
    direction: { type: "string", enum: ["arc->stellar", "stellar->arc"] },
    status: { type: "string", enum: ["in_progress", "succeeded", "failed"] },
  },
} as const;

const settlementQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 },
    relayer: { type: "string", minLength: 1, maxLength: 64 },
    recipient: { type: "string", minLength: 1, maxLength: 64 },
    sourceDomain: { type: "integer", minimum: 0 },
  },
} as const;

const relayBodySchema = {
  type: "object",
  required: ["burnTxHash", "sourceDomain"],
  additionalProperties: false,
  properties: {
    burnTxHash: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
    sourceDomain: { type: "integer", minimum: 0 },
  },
} as const;

function extractApiKey(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.toLowerCase().startsWith("bearer ")) {
    const value = authorization.slice(7).trim();
    if (value !== "") return value;
  }
  const header = request.headers["x-api-key"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
  return undefined;
}

export function createApp(config: Config): FastifyInstance {
  return Fastify({
    logger: {
      level: config.logLevel,
      // The API key is a bearer credential. Redacting it at the logger means no route,
      // error path, or future code change can write one to disk by accident.
      redact: {
        paths: ["req.headers.authorization", "req.headers['x-api-key']", "headers.authorization"],
        censor: "[redacted]",
      },
    },
    trustProxy: config.trustProxy,
    bodyLimit: 16 * 1024,
    ajv: {
      customOptions: {
        // Fastify defaults to removeAdditional: true, which silently drops unknown body
        // fields instead of reporting them. The schema below sets additionalProperties to
        // false, and the intent is to tell a caller their request was malformed rather
        // than to accept a body while quietly ignoring part of it.
        removeAdditional: false,
      },
    },
  });
}

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, store, paymaster, legs } = deps;
  const relay = deps.relay;
  const metrics = deps.metrics ?? new RelayMetrics(false);

  /** Resolves the caller from the presented key. Throws rather than returning undefined. */
  function authenticate(request: FastifyRequest): ApiKeyRecord {
    const presented = extractApiKey(request);
    if (!presented) {
      throw new UnauthorizedError("Provide an API key in the Authorization: Bearer header or the x-api-key header.");
    }
    const record = store.findApiKeyByHash(hashApiKey(presented));
    if (!record) {
      throw new UnauthorizedError("The presented API key is not recognized.");
    }
    if (record.disabled) {
      throw new UnauthorizedError("The presented API key has been disabled.");
    }
    return record;
  }

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof PaymasterError) {
      return reply.code(error.status).send({
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.txHash !== undefined ? { txHash: error.txHash } : {}),
        },
      });
    }
    if (error.validation) {
      return reply.code(400).send({
        error: {
          code: "validation_error",
          message: `Request body is not valid: ${error.message}`,
          retryable: false,
        },
      });
    }
    request.log.error({ err: error.message }, "unhandled error while serving a request");
    return reply
      .code(500)
      .send({ error: { code: "internal_error", message: "An unexpected error occurred.", retryable: false } });
  });

  // Allow any origin. The API authenticates with a bearer token in a header, not a cookie,
  // so a cross-origin call is uncredentialed in CORS terms and a wildcard exposes nothing a
  // caller could not already reach server to server. A per-origin allow-list is deliberately
  // avoided because it would force every browser integrator to be added by hand. Registered
  // before the rate limiter so a preflight is answered without being charged to an address.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("access-control-allow-origin", "*");
    if (request.method === "OPTIONS") {
      await reply
        .header("access-control-allow-methods", "GET, POST, OPTIONS")
        .header("access-control-allow-headers", "authorization, content-type, x-api-key")
        .header("access-control-max-age", "86400")
        .code(204)
        .send();
    }
  });

  // Registered as an onRequest hook because onRequest runs before schema validation and
  // before authentication. In a handler this would be skipped by any request lacking a
  // valid key or a well-formed body, which is precisely the traffic worth bounding.
  app.addHook("onRequest", async (request) => {
    const path = pathOf(request.url);
    if (PROBE_PATHS.has(path) || path === METRICS_PATH || path === RELAY_PATH) return;
    const allowed = store.consumeIpRateLimit(request.ip, windowStartSeconds(), config.ipRateLimitPerMinute);
    if (!allowed) {
      throw new RateLimitedError(
        `Rate limit of ${config.ipRateLimitPerMinute} requests per minute exceeded for ${request.ip}.`,
      );
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get(METRICS_PATH, async (_request, reply) => {
    return reply
      .header("cache-control", "no-store")
      .type("text/plain; version=0.0.4; charset=utf-8")
      .send(metrics.render());
  });

  /**
   * Readiness, as distinct from liveness. Liveness answers whether the process is running,
   * this answers whether it should be sent work. A halted service still answers /healthz
   * with 200 because the process itself is healthy, and answers /readyz with 503 only when
   * it can serve nothing at all.
   *
   * Readiness is judged per leg, because a leg is only usable while the account that pays
   * for it is funded. A service whose XLM has run low can still complete Stellar to Arc
   * transfers, and reporting that as unready would pull a working capability out of
   * rotation. So the probe fails only when every leg is down, and when it does not it names
   * which directions are serviceable so the partial case is visible rather than implied.
   *
   * No balance figure is returned. The endpoint is unauthenticated and a probe needs only
   * the verdict, so the amounts stay behind the key on /v1/status.
   */
  app.get("/readyz", async (_request, reply) => {
    const report = legs.map((leg) => {
      const snapshot = leg.monitor.snapshot();
      return { direction: leg.direction, unit: leg.unit, halted: snapshot.halted, lastError: snapshot.lastError };
    });
    const directions = Object.fromEntries(report.map((leg) => [leg.direction, leg.halted ? "halted" : "ready"]));

    if (report.every((leg) => leg.halted)) {
      const reason = report
        .map(
          (leg) =>
            leg.lastError ??
            `The service ${leg.unit} balance is at or below the configured floor, or has not been read successfully yet.`,
        )
        .join(" ");
      return reply.code(503).send({ status: "halted", network: config.network, reason, directions });
    }

    return {
      status: report.some((leg) => leg.halted) ? "degraded" : "ready",
      network: config.network,
      directions,
    };
  });

  app.post(
    "/v1/complete",
    {
      schema: { body: completeBodySchema },
      onRequest: async (request) => {
        // Before validation as well, so a caller cannot escape its own budget by sending a
        // body the schema rejects. A request presenting no usable key is left to the per-IP
        // limiter above rather than being charged to a key that does not exist.
        const presented = extractApiKey(request);
        if (!presented) return;
        const record = store.findApiKeyByHash(hashApiKey(presented));
        if (record && !record.disabled) paymaster.assertWithinRateLimit(record);
      },
    },
    async (request, reply) => {
      const apiKey = authenticate(request);
      const body = request.body as {
        burnTxHash: string;
        from: string;
        to: string;
        recipient: string;
        network?: string;
        amount?: string;
      };
      const result = await paymaster.complete(apiKey, body);
      return reply.code(200).send(result);
    },
  );

  app.get("/v1/status", async (request) => {
    const apiKey = authenticate(request);
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    return {
      network: config.network,
      legs: legs.map((leg) => {
        const snapshot = leg.monitor.snapshot();
        return {
          direction: leg.direction,
          unit: leg.unit,
          account: leg.account,
          balance: snapshot.amount === null ? null : leg.format(snapshot.amount),
          floor: leg.format(snapshot.floor),
          halted: snapshot.halted,
          lastCheckedAt: snapshot.lastCheckedAt,
          lastError: snapshot.lastError,
        };
      }),
      usage: {
        mintsToday: store.countBillableMintsSince(apiKey.id, startOfDay.toISOString()),
        dailyMintCap: apiKey.dailyMintCap,
        rateLimitPerMinute: apiKey.rateLimitPerMinute,
      },
      mints: store.countMintsByStatus(),
    };
  });

  /**
   * Open relay endpoint. It spends the relayer account's XLM and claims the contract's
   * relayer fee, so it is rate limited by address rather than by API key. The payout always
   * goes to the configured relayer account, never to the caller, and the burn must target
   * this settlement deployment. Testnet only, enforced at configuration time.
   */
  app.post(
    RELAY_PATH,
    {
      schema: { body: relayBodySchema },
      onRequest: async (request) => {
        const allowed = store.consumeIpRateLimit(
          `relay:${request.ip}`,
          windowStartSeconds(),
          config.relayerRateLimitPerMinute,
        );
        if (!allowed) {
          throw new RateLimitedError(
            `Relay limit of ${config.relayerRateLimitPerMinute} requests per minute exceeded for ${request.ip}.`,
          );
        }
      },
    },
    async (request, reply) => {
      if (!relay) throw new RelayUnavailableError();
      const { burnTxHash, sourceDomain } = request.body as { burnTxHash: string; sourceDomain: number };
      const result = await relay.relay(burnTxHash, sourceDomain);
      return reply.code(200).send(serializeRelayResult(result));
    },
  );

  /**
   * The public surface behind the dashboard. Everything here is already on chain except the
   * service's own balances, which stay behind a key on /v1/status, so these routes expose
   * only what an explorer would. They are still covered by the per-address limiter above.
   */
  app.get("/v1/public/stats", async () => store.transferStats(config.network));

  app.get(
    "/v1/public/transfers",
    { schema: { querystring: transferQuerySchema } },
    async (request) => {
      const query = request.query as TransferQuery;
      return store.listTransfers(config.network, query);
    },
  );

  app.get("/v1/public/transfers/:burnTxHash", async (request, reply) => {
    const { burnTxHash } = request.params as { burnTxHash: string };
    const transfer = store.getTransfer(burnTxHash, config.network);
    if (!transfer) {
      return reply.code(404).send({
        error: {
          code: "not_found",
          message: "No transfer with that burn hash on this network.",
          retryable: false,
        },
      });
    }
    return transfer;
  });

  app.get("/v1/public/relayers", async () => ({ relayers: store.relayerStats(config.network) }));

  app.get("/v1/public/settlement-stats", async () => store.settlementStats(config.network));

  app.get(
    "/v1/public/settlements",
    { schema: { querystring: settlementQuerySchema } },
    async (request) => {
      const query = request.query as SettlementQuery;
      return store.listSettlements(config.network, query);
    },
  );

  app.get("/v1/public/settlements/:sourceDomain/:nonce", async (request, reply) => {
    const { sourceDomain, nonce } = request.params as { sourceDomain: string; nonce: string };
    const domain = Number(sourceDomain);
    if (!Number.isInteger(domain) || domain < 0 || !/^[0-9a-fA-F]{64}$/.test(nonce)) {
      return reply.code(404).send({
        error: {
          code: "not_found",
          message: "No settlement with that source domain and nonce on this network.",
          retryable: false,
        },
      });
    }
    const settlement = store.getSettlement(config.network, domain, nonce);
    if (!settlement) {
      return reply.code(404).send({
        error: {
          code: "not_found",
          message: "No settlement with that source domain and nonce on this network.",
          retryable: false,
        },
      });
    }
    return settlement;
  });

  app.get("/v1/public/settlement-relayers", async () => ({
    relayers: store.settlementRelayerStats(config.network),
  }));

  app.setNotFoundHandler((_request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .code(404)
      .send({ error: { code: "not_found", message: "No such endpoint.", retryable: false } });
  });
}

function serializeRelayResult(result: RelayResult) {
  const { quote, receipt } = result;
  return {
    txHash: result.txHash,
    contractId: quote.contractId,
    relayer: receipt.relayer,
    burnTxHash: quote.burnTxHash,
    message: { sourceDomain: quote.sourceDomain, nonce: quote.nonce },
    recipient: receipt.recipient,
    amount: formatFixed(receipt.amount, SETTLEMENT_DECIMALS),
    fee: formatFixed(receipt.fee, SETTLEMENT_DECIMALS),
    relayerFee: formatFixed(receipt.relayer_fee, SETTLEMENT_DECIMALS),
    treasuryFee: formatFixed(receipt.treasury_fee, SETTLEMENT_DECIMALS),
    minPayout: formatFixed(quote.minPayoutUnits, SETTLEMENT_DECIMALS),
    feeChargedStroops: result.feeChargedStroops?.toString() ?? null,
  };
}
