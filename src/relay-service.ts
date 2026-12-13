import { formatFixed, scaleAmount } from "./amounts.js";
import { withReadRetries } from "./retry.js";
import {
  AttestationPendingError,
  PaymasterError,
  PayoutBelowFloorError,
  RelayRejectedError,
  RelayerNotReadyError,
  SettlementAlreadyIndexedError,
  SettlementInProgressError,
  UpstreamError,
  ValidationError,
} from "./errors.js";
import type { RelayMetrics } from "./metrics.js";
import type { SourceChain } from "./source-chains.js";
import {
  type FeeRamp,
  RelayerError,
  addressBytes32,
  decodeMessageHex,
  earliestTimeForFee,
  feeAt,
  isZeroBytes32,
  parseSettlementMessage,
  pollAttestation,
  relayerShare,
} from "./relayer.js";

const USDC_DECIMALS = 7;
const BPS_DENOMINATOR = 10_000n;
const BURN_HASH = /^0x[0-9a-fA-F]{64}$/;

/** The earliest ledger second a ramp pays the relayer at least `minPayout`. */
function profitableTime(
  maxFee: bigint,
  ramp: FeeRamp,
  relayerBps: number,
  minPayout: bigint,
): bigint | undefined {
  if (minPayout <= 0n) return ramp.start;
  if (relayerBps <= 0) return undefined;
  const bps = BigInt(relayerBps);
  const feeNeeded = (minPayout * BPS_DENOMINATOR + bps - 1n) / bps;
  return earliestTimeForFee(maxFee, ramp, feeNeeded);
}

export interface SettlementContractConfig {
  readonly usdc: string;
  readonly treasury: string;
  readonly token_messenger_minter: string;
  readonly relayer_bps: number;
  readonly max_fee_bps: number;
}

export interface SettlementReceipt {
  readonly recipient: string;
  readonly relayer: string;
  readonly source_domain: number;
  readonly nonce: Buffer;
  readonly amount: bigint;
  readonly fee: bigint;
  readonly relayer_fee: bigint;
  readonly treasury_fee: bigint;
}

export interface RelaySubmission {
  readonly txHash: string;
  readonly receipt: SettlementReceipt;
  readonly ledger: number;
  readonly ledgerClosedAt: string;
  readonly feeChargedStroops?: bigint;
}

/**
 * The chain operations the relay service needs. Keeping this narrow lets the service own
 * the policy (target checks, payout floor, duplicate suppression) while the SDK-specific
 * transaction code stays in one adapter.
 */
export interface RelayBackend {
  readonly contractId: string;
  readonly relayer: string;
  readConfig(): Promise<SettlementContractConfig>;
  checkReady(): Promise<{ readonly exists: boolean; readonly hasTrustline: boolean }>;
  readBalanceStroops(): Promise<bigint>;
  submit(messageHex: string, attestationHex: string): Promise<RelaySubmission>;
}

export interface RelayQuote {
  readonly burnTxHash: string;
  readonly contractId: string;
  readonly relayer: string;
  readonly sourceDomain: number;
  readonly nonce: string;
  readonly recipient: string;
  readonly amount: bigint;
  /** The fee the contract charges if the settlement lands now. */
  readonly fee: bigint;
  /** The most the burn can ever be charged. Equal to `fee` when the hook carries a flat fee. */
  readonly maxFee: bigint;
  /** Present when the hook carries a fee ramp. */
  readonly ramp?: FeeRamp;
  /**
   * For a ramp, the earliest ledger second at which this relayer's share reaches its payout
   * floor. Undefined when no ramp applies or the floor is unreachable.
   */
  readonly profitableAt?: bigint;
  readonly relayerFee: bigint;
  readonly treasuryFee: bigint;
  readonly minPayoutUnits: bigint;
  readonly xlmBalanceStroops: bigint;
  readonly messageHex: string;
  readonly attestationHex: string;
}

export interface RelayResult extends RelaySubmission {
  readonly quote: RelayQuote;
}

export interface SettlementRelayerOptions {
  readonly backend: RelayBackend;
  /** Chains this relayer serves. A request names its chain and must match one of these. */
  readonly sourceChains: readonly SourceChain[];
  readonly minPayoutUnits: bigint;
  readonly xlmFloorStroops: bigint;
  readonly destinationDecimals?: number;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  /** Extra attempts for read-only backend calls. Submission is never retried. Default 2. */
  readonly readRetries?: number;
  readonly readRetryDelayMs?: number;
  readonly metrics?: RelayMetrics;
  readonly pollAttestationImpl?: typeof pollAttestation;
  readonly alreadyIndexed?: (sourceDomain: number, nonce: string) => boolean;
  readonly onSettled?: (result: RelayResult) => void;
}

export class SettlementRelayer {
  private readonly backend: RelayBackend;
  private readonly sourceChains: ReadonlyMap<number, SourceChain>;
  private readonly minPayoutUnits: bigint;
  private readonly xlmFloorStroops: bigint;
  private readonly destinationDecimals: number;
  private readonly readRetries: number;
  private readonly readRetryDelayMs: number;
  private readonly pollIntervalMs: number | undefined;
  private readonly pollTimeoutMs: number | undefined;
  private readonly metrics: RelayMetrics | undefined;
  private readonly poll: typeof pollAttestation;
  private readonly alreadyIndexed: ((sourceDomain: number, nonce: string) => boolean) | undefined;
  private readonly onSettled: ((result: RelayResult) => void) | undefined;
  private readonly inFlight = new Map<string, Promise<RelayResult>>();
  private config: SettlementContractConfig | undefined;

  constructor(options: SettlementRelayerOptions) {
    this.backend = options.backend;
    this.sourceChains = new Map(options.sourceChains.map((chain) => [chain.domain, chain]));
    this.minPayoutUnits = options.minPayoutUnits;
    this.xlmFloorStroops = options.xlmFloorStroops;
    this.destinationDecimals = options.destinationDecimals ?? 7;
    this.readRetries = options.readRetries ?? 2;
    this.readRetryDelayMs = options.readRetryDelayMs ?? 300;
    this.pollIntervalMs = options.pollIntervalMs;
    this.pollTimeoutMs = options.pollTimeoutMs;
    this.metrics = options.metrics;
    this.poll = options.pollAttestationImpl ?? pollAttestation;
    this.alreadyIndexed = options.alreadyIndexed;
    this.onSettled = options.onSettled;
  }

  /**
   * Validates a burn and computes its payout without submitting anything. The CLI uses
   * this to show the quote before spending XLM, and the HTTP path calls it inside relay().
   */
  async quote(burnTxHash: string, sourceDomain: number): Promise<RelayQuote> {
    if (!BURN_HASH.test(burnTxHash)) {
      throw new ValidationError("burnTxHash must be a 0x-prefixed 32 byte transaction hash.");
    }
    const chain = this.sourceChains.get(sourceDomain);
    if (!chain) {
      throw new ValidationError(
        `Source domain ${sourceDomain} is not served by this relayer. Served domains: ${[...this.sourceChains.keys()].join(", ")}.`,
      );
    }

    const attestation = await this.attestationFor(burnTxHash, chain.domain);
    const message = this.parseMessage(attestation.message);
    if (message.sourceDomain !== chain.domain) {
      throw new RelayRejectedError(
        `The burn is from source domain ${message.sourceDomain}, not the requested ${chain.domain}.`,
      );
    }

    await this.assertReady();
    const config = await this.readConfig();
    this.assertTargets(message, config);
    const amount = scaleAmount(message.amount, chain.usdcDecimals, this.destinationDecimals);
    this.assertFeeWithinCeiling(message, config, amount);
    const balance = await this.readBalance();
    if (balance < this.xlmFloorStroops) {
      throw new RelayerNotReadyError(
        `The relayer account has ${formatFixed(balance, USDC_DECIMALS)} XLM, below the ${formatFixed(this.xlmFloorStroops, USDC_DECIMALS)} XLM floor.`,
      );
    }

    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
    const fee = message.ramp ? feeAt(message.fee, message.ramp, nowSeconds) : message.fee;
    const payout = relayerShare(fee, config.relayer_bps);
    const profitableAt = message.ramp
      ? profitableTime(message.fee, message.ramp, config.relayer_bps, this.minPayoutUnits)
      : undefined;
    if (this.alreadyIndexed?.(message.sourceDomain, message.nonce)) {
      throw new SettlementAlreadyIndexedError(
        `Settlement ${message.sourceDomain}:${message.nonce} is already indexed.`,
      );
    }

    return {
      burnTxHash,
      contractId: this.backend.contractId,
      relayer: this.backend.relayer,
      sourceDomain: message.sourceDomain,
      nonce: message.nonce,
      recipient: message.recipient,
      amount,
      fee,
      maxFee: message.fee,
      ...(message.ramp ? { ramp: message.ramp } : {}),
      ...(profitableAt !== undefined ? { profitableAt } : {}),
      relayerFee: payout,
      treasuryFee: fee - payout,
      minPayoutUnits: this.minPayoutUnits,
      xlmBalanceStroops: balance,
      messageHex: attestation.message,
      attestationHex: attestation.attestation,
    };
  }

  /** Submits a previously quoted settlement. Enforces the relayer's payout floor. */
  async settle(quote: RelayQuote): Promise<RelayResult> {
    if (quote.relayerFee < this.minPayoutUnits) {
      throw new PayoutBelowFloorError(
        `The relayer payout ${formatFixed(quote.relayerFee, USDC_DECIMALS)} USDC is below the ${formatFixed(this.minPayoutUnits, USDC_DECIMALS)} USDC minimum.`,
      );
    }

    let submitted: RelaySubmission;
    try {
      submitted = await this.backend.submit(quote.messageHex, quote.attestationHex);
    } catch (err) {
      if (err instanceof PaymasterError) throw err;
      throw new UpstreamError(err instanceof Error ? err.message : String(err));
    }

    this.metrics?.recordSettlement({
      amount: submitted.receipt.amount,
      fee: submitted.receipt.fee,
      relayerFee: submitted.receipt.relayer_fee,
      treasuryFee: submitted.receipt.treasury_fee,
    });
    const result = { ...submitted, quote };
    this.onSettled?.(result);
    return result;
  }

  /**
   * Quote and submit in one call, with a per-burn lock. The lock is process-local: it stops
   * two HTTP callers from submitting duplicate transactions for the same burn while the
   * first is in flight. The chain remains the final duplicate check.
   */
  async relay(burnTxHash: string, sourceDomain: number): Promise<RelayResult> {
    const key = `${sourceDomain}:${burnTxHash.toLowerCase()}`;
    if (this.inFlight.has(key)) {
      this.metrics?.recordRequest("settlement_in_progress");
      throw new SettlementInProgressError(`Settlement of ${burnTxHash} is already in progress.`);
    }

    this.metrics?.begin();
    const work = this.execute(burnTxHash, sourceDomain);
    this.inFlight.set(key, work);
    return work;
  }

  private async execute(burnTxHash: string, sourceDomain: number): Promise<RelayResult> {
    try {
      const quote = await this.quote(burnTxHash, sourceDomain);
      const result = await this.settle(quote);
      this.metrics?.recordRequest("settled");
      return result;
    } catch (err) {
      this.metrics?.recordRequest(err instanceof PaymasterError ? err.code : "internal_error");
      throw err;
    } finally {
      this.inFlight.delete(`${sourceDomain}:${burnTxHash.toLowerCase()}`);
      this.metrics?.end();
    }
  }

  private async attestationFor(burnTxHash: string, sourceDomain: number): Promise<{ message: string; attestation: string }> {
    try {
      return await this.poll({
        burnTxHash,
        sourceDomain,
        pollIntervalMs: this.pollIntervalMs,
        timeoutMs: this.pollTimeoutMs,
      });
    } catch (err) {
      if (err instanceof RelayerError && err.message.startsWith("Timed out waiting")) {
        throw new AttestationPendingError(err.message);
      }
      throw new UpstreamError(err instanceof Error ? err.message : String(err));
    }
  }

  private parseMessage(hex: string) {
    try {
      return parseSettlementMessage(decodeMessageHex(hex));
    } catch (err) {
      throw new RelayRejectedError(err instanceof Error ? err.message : String(err));
    }
  }

  private async readConfig(): Promise<SettlementContractConfig> {
    if (this.config) return this.config;
    let config: SettlementContractConfig;
    try {
      config = await this.withReadRetries(() => this.backend.readConfig());
    } catch (err) {
      throw new UpstreamError(err instanceof Error ? err.message : String(err));
    }
    if (
      !Number.isInteger(config.relayer_bps) ||
      config.relayer_bps < 0 ||
      config.relayer_bps > 10_000
    ) {
      throw new UpstreamError(`The settlement contract returned invalid relayer basis points.`);
    }
    if (!Number.isInteger(config.max_fee_bps) || config.max_fee_bps < 0 || config.max_fee_bps > 10_000) {
      throw new UpstreamError(`The settlement contract returned invalid maximum fee basis points.`);
    }
    this.config = config;
    return config;
  }

  private assertFeeWithinCeiling(
    message: ReturnType<typeof parseSettlementMessage>,
    config: SettlementContractConfig,
    amount: bigint,
  ): void {
    const maxFee = (amount * BigInt(config.max_fee_bps)) / BPS_DENOMINATOR;
    if (message.fee > maxFee) {
      throw new RelayRejectedError(
        `The burn fee ${formatFixed(message.fee, USDC_DECIMALS)} USDC exceeds the contract ceiling of ${formatFixed(maxFee, USDC_DECIMALS)} USDC.`,
      );
    }
  }

  private assertTargets(
    message: ReturnType<typeof parseSettlementMessage>,
    config: SettlementContractConfig,
  ): void {
    const contract = this.contractBytes();
    if (!message.mintRecipient.equals(contract)) {
      throw new RelayRejectedError("The burn mints to a different contract.");
    }

    let handler: Buffer;
    try {
      handler = addressBytes32(config.token_messenger_minter);
    } catch (err) {
      throw new UpstreamError(err instanceof Error ? err.message : String(err));
    }
    if (!message.handler.equals(handler)) {
      throw new RelayRejectedError("The burn targets a different Stellar token messenger.");
    }
    if (!isZeroBytes32(message.destinationCaller) && !message.destinationCaller.equals(contract)) {
      throw new RelayRejectedError("The burn restricts completion to a different caller.");
    }
  }

  private contractBytes(): Buffer {
    try {
      return addressBytes32(this.backend.contractId);
    } catch (err) {
      throw new UpstreamError(err instanceof Error ? err.message : String(err));
    }
  }

  private async assertReady(): Promise<void> {
    let readiness: { exists: boolean; hasTrustline: boolean };
    try {
      readiness = await this.withReadRetries(() => this.backend.checkReady());
    } catch (err) {
      throw new RelayerNotReadyError(
        `Could not check the relayer account: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!readiness.exists) {
      throw new RelayerNotReadyError(`The relayer account ${this.backend.relayer} does not exist.`);
    }
    if (!readiness.hasTrustline) {
      throw new RelayerNotReadyError(`The relayer account ${this.backend.relayer} has no USDC trustline.`);
    }
  }

  private withReadRetries<T>(read: () => Promise<T>): Promise<T> {
    return withReadRetries(read, this.readRetries, this.readRetryDelayMs);
  }

  private async readBalance(): Promise<bigint> {
    try {
      return await this.withReadRetries(() => this.backend.readBalanceStroops());
    } catch (err) {
      throw new RelayerNotReadyError(
        `Could not read the relayer XLM balance: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
