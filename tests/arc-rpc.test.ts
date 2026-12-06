import { describe, expect, it } from "vitest";
import { ARC_TESTNET_RPC_URL, arcRpcUrlFor } from "../src/arc.js";

describe("arcRpcUrlFor", () => {
  it("defaults testnet to the current Arc endpoint", () => {
    expect(arcRpcUrlFor("testnet")).toBe(ARC_TESTNET_RPC_URL);
    expect(ARC_TESTNET_RPC_URL).toBe("https://rpc.testnet.arc.io");
  });

  it("prefers an explicit override on either network", () => {
    expect(arcRpcUrlFor("testnet", "https://example.test")).toBe("https://example.test");
    expect(arcRpcUrlFor("mainnet", "https://example.test")).toBe("https://example.test");
  });
});
