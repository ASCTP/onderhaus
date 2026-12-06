import { describe, expect, it } from "vitest";
import { withReadRetries } from "../src/retry.js";

describe("withReadRetries", () => {
  it("returns the first success without retrying", async () => {
    let calls = 0;
    const value = await withReadRetries(async () => {
      calls += 1;
      return "ok";
    }, 2, 1);

    expect(value).toBe("ok");
    expect(calls).toBe(1);
  });

  it("retries a transient failure and then succeeds", async () => {
    let calls = 0;
    const value = await withReadRetries(async () => {
      calls += 1;
      if (calls < 3) throw new Error("fetch failed");
      return calls;
    }, 2, 1);

    expect(value).toBe(3);
  });

  it("throws the last error after the retries are spent", async () => {
    let calls = 0;
    await expect(
      withReadRetries(async () => {
        calls += 1;
        throw new Error(`attempt ${calls}`);
      }, 2, 1),
    ).rejects.toThrow("attempt 3");
  });
});
