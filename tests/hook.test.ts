import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { HookError, buildSettlementHook } from "../src/hook.js";
import { parseSettlementMessage } from "../src/relayer.js";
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
