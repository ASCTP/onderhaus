import { describe, expect, it, vi } from "vitest";
import {
  AttestationPendingError,
  PayoutBelowFloorError,
  RelayRejectedError,
  RelayerNotReadyError,
  SettlementAlreadyIndexedError,
  SettlementInProgressError,
  UpstreamError,
  ValidationError,
} from "../src/errors.js";
import { RelayMetrics } from "../src/metrics.js";
import { buildSettlementHook } from "../src/hook.js";
import { RelayerError } from "../src/relayer.js";
import {
  SettlementRelayer,
  type RelayBackend,
  type RelaySubmission,
  type SettlementReceipt,
} from "../src/relay-service.js";
import {
  SETTLEMENT_CONTRACT,
  STELLAR_ACCOUNT,
  TOKEN_MESSENGER,
  buildHook,
  buildMessage,
  contractBytes,
} from "./cctp-fixture.js";

const RELAYER = STELLAR_ACCOUNT;
const BURN = `0x${"ab".repeat(32)}`;
import { findSourceChain } from "../src/source-chains.js";
const ARC = findSourceChain(26)!;
const NONCE = "07".repeat(32);

function message(options: { handler?: Buffer; mintRecipient?: Buffer; destinationCaller?: Buffer; sourceDomain?: number; amount?: bigint; fee?: bigint } = {}) {
  return buildMessage(buildHook("GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI", options.fee ?? 100_000n), options.amount ?? 500_000n, {
    handler: options.handler ?? contractBytes(TOKEN_MESSENGER),
    mintRecipient: options.mintRecipient ?? contractBytes(SETTLEMENT_CONTRACT),
    destinationCaller: options.destinationCaller ?? contractBytes(SETTLEMENT_CONTRACT),
    sourceDomain: options.sourceDomain ?? 26,
  });
}

function receipt(overrides: Partial<SettlementReceipt> = {}): SettlementReceipt {
  return {
    recipient: STELLAR_ACCOUNT,
    relayer: RELAYER,
    source_domain: 26,
    nonce: Buffer.from(NONCE, "hex"),
    amount: 5_000_000n,
    fee: 100_000n,
    relayer_fee: 70_000n,
    treasury_fee: 30_000n,
    ...overrides,
  };
}

function fakeBackend(overrides: Partial<RelayBackend> = {}): RelayBackend {
  return {
    contractId: SETTLEMENT_CONTRACT,
    relayer: RELAYER,
    readConfig: async () => ({
      usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      treasury: STELLAR_ACCOUNT,
      token_messenger_minter: TOKEN_MESSENGER,
      relayer_bps: 7_000,
      max_fee_bps: 500,
    }),
    checkReady: async () => ({ exists: true, hasTrustline: true }),
    readBalanceStroops: async () => 10_0000000n,
    submit: async () => ({
      txHash: "settle-tx",
      receipt: receipt(),
      ledger: 1,
      ledgerClosedAt: "2026-11-12T20:07:29Z",
      feeChargedStroops: 12_345n,
    }),
    ...overrides,
  };
}

function service(
  backend: RelayBackend,
  options: {
    metrics?: RelayMetrics;
    alreadyIndexed?: (d: number, n: string) => boolean;
    onSettled?: (result: import("../src/relay-service.js").RelayResult) => void;
  } = {},
) {
  return new SettlementRelayer({
    backend,
    sourceChains: [ARC],
    minPayoutUnits: 50_000n,
    xlmFloorStroops: 1_0000000n,
    metrics: options.metrics,
    alreadyIndexed: options.alreadyIndexed,
    onSettled: options.onSettled,
    pollAttestationImpl: (async () => ({
      message: `0x${message().toString("hex")}`,
      attestation: "0xbeef",
    })) as typeof import("../src/relayer.js").pollAttestation,
  });
}

describe("SettlementRelayer", () => {
  it("quotes the 70/30 split and the message identity", async () => {
    const relayer = service(fakeBackend());
    const quote = await relayer.quote(BURN, 26);

    expect(quote.sourceDomain).toBe(26);
    expect(quote.nonce).toBe(NONCE);
    expect(quote.amount).toBe(5_000_000n);
    expect(quote.fee).toBe(100_000n);
    expect(quote.relayerFee).toBe(70_000n);
    expect(quote.treasuryFee).toBe(30_000n);
    expect(quote.xlmBalanceStroops).toBe(10_0000000n);
    expect(quote.minPayoutUnits).toBe(50_000n);
  });

  it("settles a quoted burn and records the receipt", async () => {
    const metrics = new RelayMetrics(true);
    const onSettled = vi.fn();
    const relayer = service(fakeBackend(), { metrics, onSettled });
    const quote = await relayer.quote(BURN, 26);
    const result = await relayer.settle(quote);

    expect(result.txHash).toBe("settle-tx");
    expect(result.quote).toBe(quote);
    expect(result.receipt.relayer_fee).toBe(70_000n);
    expect(onSettled).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledWith(result);
    expect(metrics.render()).toContain("onderhaus_relay_settlements_total 1");
    expect(metrics.render()).toContain("onderhaus_relay_payout_usdc_micro_total 7000");
  });

  it("refuses a payout below the configured floor", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 80_000n,
      xlmFloorStroops: 1_0000000n,
      pollAttestationImpl: (async () => ({
        message: `0x${message().toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });
    const quote = await relayer.quote(BURN, 26);

    await expect(relayer.settle(quote)).rejects.toBeInstanceOf(PayoutBelowFloorError);
  });

  it("rejects a burn that mints to a different contract", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ mintRecipient: Buffer.alloc(32, 0x44) }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  it("rejects a burn aimed at a different token messenger", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ handler: Buffer.alloc(32, 0x44) }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  it("rejects a burn restricted to a different caller", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ destinationCaller: Buffer.alloc(32, 0x44) }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  it("accepts a zero destination caller", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ destinationCaller: Buffer.alloc(32) }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).resolves.toMatchObject({ sourceDomain: 26 });
  });

  it("rejects a fee above the contract ceiling before submitting", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ amount: 100_000n, fee: 100_000n }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  it("rejects a message from a different source domain", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message({ sourceDomain: 0 }).toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  it("rejects a source domain the relayer does not serve before touching the network", async () => {
    const relayer = service(fakeBackend());
    await expect(relayer.quote(BURN, 6)).rejects.toBeInstanceOf(ValidationError);
  });

  it("serves several chains and checks the message against the requested one", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [findSourceChain(6)!, ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => ({
        message: `0x${message().toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).resolves.toMatchObject({ sourceDomain: 26 });
    await expect(relayer.quote(BURN, 6)).rejects.toBeInstanceOf(RelayRejectedError);
  });

  function relayerWith(backend: RelayBackend, readRetries = 2) {
    return new SettlementRelayer({
      backend,
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      readRetries,
      readRetryDelayMs: 1,
      pollAttestationImpl: (async () => ({
        message: `0x${message().toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });
  }

  it("retries a read that fails transiently", async () => {
    let calls = 0;
    const backend = fakeBackend({
      readBalanceStroops: async () => {
        calls += 1;
        if (calls < 3) throw new Error("fetch failed");
        return 10_0000000n;
      },
    });

    await expect(relayerWith(backend).quote(BURN, 26)).resolves.toMatchObject({ sourceDomain: 26 });
    expect(calls).toBe(3);
  });

  it("still fails when a read keeps failing", async () => {
    let calls = 0;
    const backend = fakeBackend({
      readBalanceStroops: async () => {
        calls += 1;
        throw new Error("fetch failed");
      },
    });

    await expect(relayerWith(backend).quote(BURN, 26)).rejects.toBeInstanceOf(RelayerNotReadyError);
    expect(calls).toBe(3);
  });

  it("never retries a submission", async () => {
    let calls = 0;
    const backend = fakeBackend({
      submit: async () => {
        calls += 1;
        throw new Error("network dropped");
      },
    });
    const relayer = relayerWith(backend);
    const quote = await relayer.quote(BURN, 26);

    await expect(relayer.settle(quote)).rejects.toBeDefined();
    expect(calls).toBe(1);
  });

  it("rejects an invalid burn hash before touching the network", async () => {
    const relayer = service(fakeBackend());
    await expect(relayer.quote("0x1234", 26)).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuses when the relayer account has no USDC trustline", async () => {
    const relayer = service(
      fakeBackend({ checkReady: async () => ({ exists: true, hasTrustline: false }) }),
    );
    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayerNotReadyError);
  });

  it("refuses when the relayer XLM balance is below the floor", async () => {
    const relayer = service(fakeBackend({ readBalanceStroops: async () => 1n }));
    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(RelayerNotReadyError);
  });

  it("refuses to settle an already indexed message", async () => {
    const relayer = service(fakeBackend(), { alreadyIndexed: () => true });
    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(SettlementAlreadyIndexedError);
  });

  it("maps an Iris timeout to a retryable attestation pending error", async () => {
    const relayer = new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 0n,
      xlmFloorStroops: 0n,
      pollAttestationImpl: (async () => {
        throw new RelayerError("Timed out waiting for an Iris attestation of 0xabc");
      }) as typeof import("../src/relayer.js").pollAttestation,
    });

    await expect(relayer.quote(BURN, 26)).rejects.toBeInstanceOf(AttestationPendingError);
  });

  it("maps a backend submission error to an upstream error", async () => {
    const relayer = service(
      fakeBackend({
        submit: async () => {
          throw new RelayerError("Stellar transaction failed");
        },
      }),
    );
    const quote = await relayer.quote(BURN, 26);
    await expect(relayer.settle(quote)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("rejects a second relay for the same burn while the first is in flight", async () => {
    let resolveSubmit: ((value: RelaySubmission) => void) | undefined;
    const submit = vi.fn(
      () =>
        new Promise<RelaySubmission>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const metrics = new RelayMetrics(true);
    const relayer = service(fakeBackend({ submit }), { metrics });

    const first = relayer.relay(BURN, 26);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(submit).toHaveBeenCalledTimes(1);

    await expect(relayer.relay(BURN, 26)).rejects.toBeInstanceOf(SettlementInProgressError);
    expect(metrics.render()).toContain('onderhaus_relay_requests_total{outcome="settlement_in_progress"} 1');

    resolveSubmit?.({
      txHash: "settle-tx",
      receipt: receipt(),
      ledger: 1,
      ledgerClosedAt: "2026-11-12T20:07:29Z",
    });
    await expect(first).resolves.toMatchObject({ txHash: "settle-tx" });
    expect(metrics.render()).toContain("onderhaus_relay_in_flight 0");
    expect(metrics.render()).toContain("onderhaus_relay_settlements_total 1");
  });
});

describe("SettlementRelayer with a fee ramp", () => {
  const START = 1_900_000_000n;
  const RAMP_RECIPIENT = "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";

  function rampService() {
    const hook = buildSettlementHook({
      recipient: RAMP_RECIPIENT,
      ramp: { maxFee: 100_000n, start: START, durationSecs: 100 },
    });
    const rampMessage = buildMessage(hook, 500_000n, {
      handler: contractBytes(TOKEN_MESSENGER),
      mintRecipient: contractBytes(SETTLEMENT_CONTRACT),
      destinationCaller: contractBytes(SETTLEMENT_CONTRACT),
      sourceDomain: 26,
    });
    return new SettlementRelayer({
      backend: fakeBackend(),
      sourceChains: [ARC],
      minPayoutUnits: 50_000n,
      xlmFloorStroops: 1_0000000n,
      pollAttestationImpl: (async () => ({
        message: `0x${rampMessage.toString("hex")}`,
        attestation: "0xbeef",
      })) as typeof import("../src/relayer.js").pollAttestation,
    });
  }

  it("quotes the fee as it stands now and when the relayer share first clears the floor", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Number(START + 50n) * 1000);
      const quote = await rampService().quote(BURN, 26);

      expect(quote.maxFee).toBe(100_000n);
      expect(quote.fee).toBe(50_000n);
      expect(quote.relayerFee).toBe(35_000n);
      expect(quote.treasuryFee).toBe(15_000n);
      expect(quote.ramp).toEqual({ start: START, durationSecs: 100 });
      expect(quote.profitableAt).toBe(START + 72n);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to settle while the ramp pays below the payout floor", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Number(START + 50n) * 1000);
      const relayer = rampService();
      const quote = await relayer.quote(BURN, 26);

      await expect(relayer.settle(quote)).rejects.toBeInstanceOf(PayoutBelowFloorError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles once the ramp has risen past the floor", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Number(START + 80n) * 1000);
      const relayer = rampService();
      const quote = await relayer.quote(BURN, 26);

      expect(quote.fee).toBe(80_000n);
      expect(quote.relayerFee).toBe(56_000n);
      await expect(relayer.settle(quote)).resolves.toMatchObject({ txHash: "settle-tx" });
    } finally {
      vi.useRealTimers();
    }
  });
});
