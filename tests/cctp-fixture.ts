import { StrKey } from "@stellar/stellar-sdk";

export const SETTLEMENT_CONTRACT = "CARSIIMF4ERN5V2TTTQT4ACFFKJKKDZAD4RLV64B6D2I5S4UDFHPQN2R";
export const TOKEN_MESSENGER = "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP";
export const STELLAR_ACCOUNT = "GAUVTGIX55JJ5PX27CYDJ2T6E4KOGEZSDXW4A7UHPJ3GDOMLWDKY2USH";

export const BODY_AMOUNT_OFFSET = 148 + 68;
export const HEADER_SOURCE_DOMAIN_OFFSET = 4;
export const HEADER_NONCE_OFFSET = 12;
export const HEADER_RECIPIENT_OFFSET = 76;
export const HEADER_DESTINATION_CALLER_OFFSET = 108;
export const BODY_MINT_RECIPIENT_OFFSET = 148 + 36;
export const BODY_HOOK_OFFSET = 148 + 228;

export interface MessageParts {
  readonly sourceDomain?: number;
  readonly nonceFill?: number;
  readonly handler?: Buffer;
  readonly mintRecipient?: Buffer;
  readonly destinationCaller?: Buffer;
}

export function contractBytes(address: string): Buffer {
  return Buffer.from(StrKey.decodeContract(address));
}

export function buildHook(recipient: string, fee?: bigint, version = 0): Buffer {
  const strkey = Buffer.from(recipient, "utf8");
  const hook = Buffer.alloc(32 + strkey.length + (fee === undefined ? 0 : 16));
  hook.writeUInt32BE(version, 24);
  hook.writeUInt32BE(strkey.length, 28);
  strkey.copy(hook, 32);
  if (fee !== undefined) {
    let value = fee;
    for (let index = 15; index >= 0; index -= 1) {
      hook[32 + strkey.length + index] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return hook;
}

export function buildMessage(hook: Buffer, amount = 5_000_000n, parts: MessageParts = {}): Buffer {
  const message = Buffer.alloc(BODY_HOOK_OFFSET + hook.length);
  message.writeUInt32BE(parts.sourceDomain ?? 26, HEADER_SOURCE_DOMAIN_OFFSET);
  message.fill(parts.nonceFill ?? 0x07, HEADER_NONCE_OFFSET, HEADER_NONCE_OFFSET + 32);
  (parts.handler ?? Buffer.alloc(32, 0x11)).copy(message, HEADER_RECIPIENT_OFFSET);
  (parts.destinationCaller ?? Buffer.alloc(32, 0x22)).copy(message, HEADER_DESTINATION_CALLER_OFFSET);
  (parts.mintRecipient ?? Buffer.alloc(32, 0x33)).copy(message, BODY_MINT_RECIPIENT_OFFSET);
  writeU256(message, BODY_AMOUNT_OFFSET, amount);
  hook.copy(message, BODY_HOOK_OFFSET);
  return message;
}

export function writeU256(target: Buffer, offset: number, value: bigint): void {
  for (let index = 0; index < 32; index += 1) {
    target[offset + 31 - index] = Number((value >> BigInt(8 * index)) & 0xffn);
  }
}
