import { StrKey } from "@stellar/stellar-sdk";
import { scaleAmount } from "./amounts.js";

/**
 * Builds the CCTP hook data the settlement contract parses. The contract is both the mint
 * recipient and the destination caller, so a burn whose hook it rejects can never be
 * completed and the minted USDC stays in the contract. Everything the contract would reject
 * is therefore checked here, before a burn exists.
 *
 * Layout: 32 byte header with the hook version at bytes 24 to 27 and the recipient length at
 * bytes 28 to 31, then the recipient strkey as UTF-8, then the fee terms.
 *
 * Version 0 ends with a 16 byte big endian signed flat fee. Version 1 ends with a fee ramp: the
 * 16 byte maximum fee, an 8 byte big endian start timestamp in ledger seconds, and a 4 byte big
 * endian duration in seconds. The ramp charges nothing at its start and grows linearly to the
 * maximum, so relayers compete on price by how early they settle.
 */

const HOOK_VERSION_OFFSET = 24;
const HOOK_LENGTH_OFFSET = 28;
const HOOK_RECIPIENT_OFFSET = 32;
const FEE_PAYLOAD_LEN = 16;
const RAMP_PAYLOAD_LEN = 28;
const MAX_U32 = 0xffff_ffff;
const MAX_U64 = (1n << 64n) - 1n;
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

/** A fee that grows linearly from zero at `start` to `maxFee` after `durationSecs`. */
export interface HookFeeRamp {
  /** The most the burn can be charged, in Stellar USDC units at 7 decimals. */
  readonly maxFee: bigint;
  /** Ledger timestamp in seconds at which the fee is zero and starts to grow. */
  readonly start: bigint;
  /** Seconds the fee takes to reach `maxFee`. Zero makes the fee flat at `maxFee`. */
  readonly durationSecs: number;
}

export type SettlementHookOptions = SettlementHookBase &
  (
    | {
        /** Flat fee in Stellar USDC units at 7 decimals, not the source chain's 6. */
        readonly fee: bigint;
        readonly ramp?: undefined;
      }
    | {
        readonly fee?: undefined;
        /** Relayers compete on price: the fee rises from zero, so the earliest relayer wins. */
        readonly ramp: HookFeeRamp;
      }
  );

interface SettlementHookBase {
  /** Final recipient: a G, C, or M strkey. */
  readonly recipient: string;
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
  const { recipient, ramp } = options;
  const fee = ramp ? ramp.maxFee : options.fee;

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
  if (ramp) {
    if (typeof ramp.start !== "bigint" || ramp.start < 0n || ramp.start > MAX_U64) {
      throw new HookError("The ramp start must be a bigint timestamp that fits in 64 bits.");
    }
    if (!Number.isInteger(ramp.durationSecs) || ramp.durationSecs < 0 || ramp.durationSecs > MAX_U32) {
      throw new HookError("The ramp duration must be an integer number of seconds that fits in 32 bits.");
    }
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
  const payloadLength = ramp ? RAMP_PAYLOAD_LEN : FEE_PAYLOAD_LEN;
  const hook = Buffer.alloc(HOOK_RECIPIENT_OFFSET + strkey.length + payloadLength);
  hook.writeUInt32BE(ramp ? 1 : 0, HOOK_VERSION_OFFSET);
  hook.writeUInt32BE(strkey.length, HOOK_LENGTH_OFFSET);
  strkey.copy(hook, HOOK_RECIPIENT_OFFSET);

  const feeOffset = HOOK_RECIPIENT_OFFSET + strkey.length;
  let value = fee;
  for (let index = FEE_PAYLOAD_LEN - 1; index >= 0; index -= 1) {
    hook[feeOffset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
  if (ramp) {
    hook.writeBigUInt64BE(ramp.start, feeOffset + FEE_PAYLOAD_LEN);
    hook.writeUInt32BE(ramp.durationSecs, feeOffset + FEE_PAYLOAD_LEN + 8);
  }
  return hook;
}
