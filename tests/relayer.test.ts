import { describe, expect, it } from "vitest";
import {
  RelayerError,
  addressBytes32,
  decodeMessageHex,
  isZeroBytes32,
  parseSettlementMessage,
  pollAttestation,
  relayerShare,
} from "../src/relayer.js";
import {
  SETTLEMENT_CONTRACT as C,
  STELLAR_ACCOUNT as G,
  buildHook,
  buildMessage,
} from "./cctp-fixture.js";

describe("parseSettlementMessage", () => {
  it("reads the amount, fee, and contract recipient from a settlement message", () => {
    const parsed = parseSettlementMessage(buildMessage(buildHook(C, 100_000n)));

    expect(parsed.amount).toBe(5_000_000n);
    expect(parsed.fee).toBe(100_000n);
    expect(parsed.recipient).toBe(C);
    expect(parsed.sourceDomain).toBe(26);
    expect(parsed.nonce).toBe("07".repeat(32));
    expect(parsed.handler).toEqual(Buffer.alloc(32, 0x11));
    expect(parsed.mintRecipient).toEqual(Buffer.alloc(32, 0x33));
    expect(parsed.destinationCaller).toEqual(Buffer.alloc(32, 0x22));
  });

  it("reads an account recipient and a zero fee when there is no fee payload", () => {
    const parsed = parseSettlementMessage(buildMessage(buildHook(G)));

    expect(parsed.fee).toBe(0n);
    expect(parsed.recipient).toBe(G);
  });

  it("rejects a negative fee", () => {
    expect(() => parseSettlementMessage(buildMessage(buildHook(C, -1n)))).toThrow(RelayerError);
  });

  it("rejects an unsupported hook version", () => {
    expect(() => parseSettlementMessage(buildMessage(buildHook(C, 1n, 1)))).toThrow(
      "Unsupported hook version 1",
    );
  });

  it("rejects a message shorter than the burn body", () => {
    expect(() => parseSettlementMessage(Buffer.alloc(375))).toThrow("shorter than a full burn body");
  });

  it("rejects an invalid recipient", () => {
    expect(() => parseSettlementMessage(buildMessage(buildHook("not-a-strkey", 1n)))).toThrow(
      "not a valid Stellar address",
    );
  });

  it("rejects a trailing payload that is not a fee", () => {
    const message = buildMessage(Buffer.concat([buildHook(C, 1n), Buffer.from([0])]));
    expect(() => parseSettlementMessage(message)).toThrow("trailing bytes");
  });
});

describe("bytes32 helpers", () => {
  it("recognizes the zero address", () => {
    expect(isZeroBytes32(Buffer.alloc(32))).toBe(true);
    expect(isZeroBytes32(Buffer.alloc(32, 1))).toBe(false);
  });

  it("converts a contract address into its payload", () => {
    expect(addressBytes32(C)).toHaveLength(32);
    expect(addressBytes32(C).equals(addressBytes32(C))).toBe(true);
  });

  it("rejects an account address", () => {
    expect(() => addressBytes32(G)).toThrow(RelayerError);
  });
});

describe("relayerShare", () => {
  it("takes the configured basis-point share of the fee", () => {
    expect(relayerShare(100_000n, 7_000)).toBe(70_000n);
    expect(relayerShare(100_000n, 0)).toBe(0n);
    expect(relayerShare(100_000n, 10_000)).toBe(100_000n);
  });

  it("rounds down", () => {
    expect(relayerShare(1n, 7_000)).toBe(0n);
    expect(relayerShare(3n, 7_000)).toBe(2n);
  });

  it("rejects a share outside the basis-point range", () => {
    expect(() => relayerShare(1n, 10_001)).toThrow(RelayerError);
    expect(() => relayerShare(1n, -1)).toThrow(RelayerError);
  });
});

describe("decodeMessageHex", () => {
  it("decodes a 0x-prefixed hex message", () => {
    expect(decodeMessageHex("0xdeadbeef").toString("hex")).toBe("deadbeef");
  });

  it("rejects malformed hex", () => {
    expect(() => decodeMessageHex("deadbeef")).toThrow(RelayerError);
    expect(() => decodeMessageHex("0xabc")).toThrow(RelayerError);
  });
});

describe("pollAttestation", () => {
  it("returns the message and attestation once Iris completes", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          messages: [{ status: "complete", message: "0xdead", attestation: "0xbeef" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    await expect(
      pollAttestation({
        burnTxHash: "0xabc",
        sourceDomain: 26,
        fetchImpl,
        pollIntervalMs: 0,
        timeoutMs: 1_000,
      }),
    ).resolves.toEqual({ message: "0xdead", attestation: "0xbeef" });
  });

  it("times out when Iris never completes", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ messages: [{ status: "pending" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    await expect(
      pollAttestation({
        burnTxHash: "0xabc",
        sourceDomain: 26,
        fetchImpl,
        pollIntervalMs: 0,
        timeoutMs: 0,
      }),
    ).rejects.toThrow("Timed out waiting for an Iris attestation");
  });
});
