import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { HookError, buildSettlementHook } from "../src/hook.js";
import { earliestTimeForFee, feeAt, parseSettlementMessage } from "../src/relayer.js";
import { SETTLEMENT_CONTRACT, STELLAR_ACCOUNT, buildHook, buildMessage } from "./cctp-fixture.js";

describe("buildSettlementHook", () => {
  it("matches the layout the contract parses", () => {
    const hook = buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 100_000n });

    expect(hook.equals(buildHook(STELLAR_ACCOUNT, 100_000n))).toBe(true);
  });

  it("round trips through the relayer's message parser", () => {
    const hook = buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 123_456n });
    const parsed = parseSettlementMessage(buildMessage(hook, 5_000_000n));

    expect(parsed.recipient).toBe(STELLAR_ACCOUNT);
    expect(parsed.fee).toBe(123_456n);
  });

  it("accepts contract and muxed recipients", () => {
    const muxed = StrKey.encodeMed25519PublicKey(
      Buffer.concat([StrKey.decodeEd25519PublicKey(STELLAR_ACCOUNT), Buffer.alloc(8, 1)]),
    );

    expect(() => buildSettlementHook({ recipient: SETTLEMENT_CONTRACT, fee: 0n })).not.toThrow();
    expect(() => buildSettlementHook({ recipient: muxed, fee: 0n })).not.toThrow();
  });

  it("rejects a recipient that is not a Stellar address", () => {
    expect(() => buildSettlementHook({ recipient: "0x1234", fee: 0n })).toThrow(HookError);
    expect(() => buildSettlementHook({ recipient: `${STELLAR_ACCOUNT}x`, fee: 0n })).toThrow(HookError);
  });

  it("rejects a recipient the contract refuses", () => {
    expect(() =>
      buildSettlementHook({
        recipient: SETTLEMENT_CONTRACT,
        fee: 0n,
        disallowRecipients: [SETTLEMENT_CONTRACT],
      }),
    ).toThrow(HookError);
  });

  it("rejects a negative or oversized fee", () => {
    expect(() => buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: -1n })).toThrow(HookError);
    expect(() => buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 1n << 127n })).toThrow(HookError);
    expect(() => buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 5 as unknown as bigint })).toThrow(
      HookError,
    );
  });

  it("accepts a fee exactly at the ceiling and rejects one above it", () => {
    const burn = { amount: 200_000n, sourceDecimals: 6, maxFeeBps: 500 };

    // 0.2 USDC minted is 2_000_000 units at 7 decimals, and 5 percent of that is 100_000.
    expect(() => buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 100_000n, burn })).not.toThrow();
    expect(() => buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 100_001n, burn })).toThrow(HookError);
  });

  it("cannot detect a 6 decimal fee that is still under the ceiling", () => {
    // A 0.01 fee entered at 6 decimals is 10_000, ten times too small. It is under the
    // ceiling, so nothing can flag it. That is why the fee is documented as 7 decimals.
    const burn = { amount: 200_000n, sourceDecimals: 6, maxFeeBps: 500 };
    const hook = buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 10_000n, burn });

    expect(parseSettlementMessage(buildMessage(hook, 2_000_000n)).fee).toBe(10_000n);
  });

  it("rejects a non-positive burn amount and a bad ceiling", () => {
    const base = { recipient: STELLAR_ACCOUNT, fee: 0n };

    expect(() =>
      buildSettlementHook({ ...base, burn: { amount: 0n, sourceDecimals: 6, maxFeeBps: 500 } }),
    ).toThrow(HookError);
    expect(() =>
      buildSettlementHook({ ...base, burn: { amount: 1n, sourceDecimals: 6, maxFeeBps: 10_001 } }),
    ).toThrow(HookError);
  });

  it("produces a fresh account recipient hook of the expected length", () => {
    const recipient = Keypair.random().publicKey();
    const hook = buildSettlementHook({ recipient, fee: 1n });

    expect(hook.length).toBe(32 + 56 + 16);
  });
});

describe("fee ramp hooks", () => {
  const RAMP = { maxFee: 50n, start: 1_000n, durationSecs: 100 };

  it("round trips through the relayer's message parser", () => {
    const hook = buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: RAMP });
    const parsed = parseSettlementMessage(buildMessage(hook, 5_000_000n));

    expect(parsed.recipient).toBe(STELLAR_ACCOUNT);
    expect(parsed.fee).toBe(50n);
    expect(parsed.ramp).toEqual({ start: 1_000n, durationSecs: 100 });
  });

  it("is version 1 with a 28 byte payload", () => {
    const flat = buildSettlementHook({ recipient: STELLAR_ACCOUNT, fee: 50n });
    const ramp = buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: RAMP });

    expect(flat.readUInt32BE(24)).toBe(0);
    expect(ramp.readUInt32BE(24)).toBe(1);
    expect(ramp.length - flat.length).toBe(12);
  });

  it("checks the maximum fee against the contract ceiling", () => {
    expect(() =>
      buildSettlementHook({
        recipient: STELLAR_ACCOUNT,
        ramp: { ...RAMP, maxFee: 101n },
        burn: { amount: 100n, sourceDecimals: 7, maxFeeBps: 10_000 / 100 },
      }),
    ).toThrow(HookError);
    expect(() =>
      buildSettlementHook({
        recipient: STELLAR_ACCOUNT,
        ramp: { ...RAMP, maxFee: 1n },
        burn: { amount: 100n, sourceDecimals: 7, maxFeeBps: 10_000 / 100 },
      }),
    ).not.toThrow();
  });

  it("rejects a start or duration that does not fit its field", () => {
    expect(() =>
      buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: { ...RAMP, start: -1n } }),
    ).toThrow(HookError);
    expect(() =>
      buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: { ...RAMP, start: 1n << 64n } }),
    ).toThrow(HookError);
    expect(() =>
      buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: { ...RAMP, durationSecs: -1 } }),
    ).toThrow(HookError);
    expect(() =>
      buildSettlementHook({ recipient: STELLAR_ACCOUNT, ramp: { ...RAMP, durationSecs: 2 ** 32 } }),
    ).toThrow(HookError);
  });
});

describe("feeAt", () => {
  // The same vectors the contract tests check against its own fee_at.
  const ramp = { start: 1_000n, durationSecs: 100 };

  it("charges nothing up to the start, then grows linearly to the maximum", () => {
    expect(feeAt(50n, ramp, 0n)).toBe(0n);
    expect(feeAt(50n, ramp, 1_000n)).toBe(0n);
    expect(feeAt(50n, ramp, 1_001n)).toBe(0n);
    expect(feeAt(50n, ramp, 1_050n)).toBe(25n);
    expect(feeAt(50n, ramp, 1_099n)).toBe(49n);
    expect(feeAt(50n, ramp, 1_100n)).toBe(50n);
    expect(feeAt(50n, ramp, 9_999_999n)).toBe(50n);
  });

  it("is flat at the maximum when the duration is zero", () => {
    expect(feeAt(50n, { start: 1_000n, durationSecs: 0 }, 10n)).toBe(50n);
  });

  it("never decreases and never exceeds the maximum", () => {
    for (const [maxFee, start, durationSecs] of [
      [50n, 1_000n, 100],
      [1n, 0n, 7],
      [999_999n, 5n, 3_600],
      [0n, 10n, 10],
      [123n, 50n, 1],
    ] as const) {
      let previous = 0n;
      for (let at = 0n; at < start + BigInt(durationSecs) + 20n; at += 1n) {
        const fee = feeAt(maxFee, { start, durationSecs }, at);
        expect(fee).toBeGreaterThanOrEqual(previous);
        expect(fee).toBeLessThanOrEqual(maxFee);
        previous = fee;
      }
      expect(previous).toBe(maxFee);
    }
  });
});

describe("earliestTimeForFee", () => {
  const ramp = { start: 1_000n, durationSecs: 100 };

  it("returns the first second at which the ramp reaches the target", () => {
    for (const target of [1n, 10n, 25n, 49n, 50n]) {
      const at = earliestTimeForFee(50n, ramp, target)!;
      expect(feeAt(50n, ramp, at)).toBeGreaterThanOrEqual(target);
      expect(feeAt(50n, ramp, at - 1n)).toBeLessThan(target);
    }
  });

  it("is the start for a zero target and undefined above the maximum", () => {
    expect(earliestTimeForFee(50n, ramp, 0n)).toBe(1_000n);
    expect(earliestTimeForFee(50n, ramp, 51n)).toBeUndefined();
  });
});
