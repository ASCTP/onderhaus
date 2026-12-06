import { StrKey } from "@stellar/stellar-sdk";
import { scaleAmount } from "./amounts.js";

/**
 * Builds the CCTP hook data the settlement contract parses. The contract is both the mint
 * recipient and the destination caller, so a burn whose hook it rejects can never be
 * completed and the minted USDC stays in the contract. Everything the contract would reject
 * is therefore checked here, before a burn exists.
 *
 * Layout: 32 byte header with the hook version at bytes 24 to 27 and the recipient length at
 * bytes 28 to 31, then the recipient strkey as UTF-8, then an optional 16 byte big endian
 * signed fee.
 */

const HOOK_VERSION_OFFSET = 24;
const HOOK_LENGTH_OFFSET = 28;
const HOOK_RECIPIENT_OFFSET = 32;
const FEE_PAYLOAD_LEN = 16;
const MAX_I128 = (1n << 127n) - 1n;
const BPS_DENOMINATOR = 10_000n;

/** Stellar USDC has 7 decimals, and the fee in the hook is always expressed at that scale. */
export const HOOK_FEE_DECIMALS = 7;

export class HookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HookError";
  }
}

export interface SettlementHookOptions {
  /** Final recipient: a G, C, or M strkey. */
  readonly recipient: string;
  /** Fee in Stellar USDC units at 7 decimals, not the source chain's 6. */
  readonly fee: bigint;
  /**
   * When given, the fee is checked against the contract's ceiling before the hook is built.
   * `amount` is what the burn is expected to mint, in source chain units. If the burn carries
   * a CCTP maxFee, subtract it first, since the contract measures the amount actually minted.
   */
  readonly burn?: {
    readonly amount: bigint;
    readonly sourceDecimals: number;
    readonly maxFeeBps: number;
  };
  /** Addresses the contract refuses as a recipient, such as the contract itself and USDC. */
  readonly disallowRecipients?: readonly string[];
}

export function buildSettlementHook(options: SettlementHookOptions): Buffer {
  const { recipient, fee } = options;

  if (
    !StrKey.isValidEd25519PublicKey(recipient) &&
    !StrKey.isValidContract(recipient) &&
    !StrKey.isValidMed25519PublicKey(recipient)
  ) {
    throw new HookError(`The recipient is not a valid Stellar address: ${recipient}`);
  }
  if (options.disallowRecipients?.includes(recipient)) {
    throw new HookError(`The contract refuses ${recipient} as a recipient.`);
  }

  if (typeof fee !== "bigint" || fee < 0n) {
    throw new HookError("The fee must be a non-negative bigint in 7 decimal units.");
  }
  if (fee > MAX_I128) {
    throw new HookError("The fee does not fit in a signed 128 bit integer.");
  }

  if (options.burn) {
    const { amount, sourceDecimals, maxFeeBps } = options.burn;
    if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 10_000) {
      throw new HookError(`maxFeeBps must be an integer from 0 to 10000, got ${maxFeeBps}`);
    }
    if (amount <= 0n) throw new HookError("The burn amount must be positive.");
    const minted = scaleAmount(amount, sourceDecimals, HOOK_FEE_DECIMALS);
    const ceiling = (minted * BigInt(maxFeeBps)) / BPS_DENOMINATOR;
    if (fee > ceiling) {
      throw new HookError(
        `The fee ${fee} exceeds the contract ceiling of ${ceiling} (${maxFeeBps} bps of ${minted}), at 7 decimals.`,
      );
    }
  }

  const strkey = Buffer.from(recipient, "utf8");
  const hook = Buffer.alloc(HOOK_RECIPIENT_OFFSET + strkey.length + FEE_PAYLOAD_LEN);
  hook.writeUInt32BE(0, HOOK_VERSION_OFFSET);
  hook.writeUInt32BE(strkey.length, HOOK_LENGTH_OFFSET);
  strkey.copy(hook, HOOK_RECIPIENT_OFFSET);

  const feeOffset = HOOK_RECIPIENT_OFFSET + strkey.length;
  let value = fee;
  for (let index = FEE_PAYLOAD_LEN - 1; index >= 0; index -= 1) {
    hook[feeOffset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return hook;
}
