/**
 * Arc-side plumbing the service needs on top of the SDK: building the service signer from
 * a private key, and reading that account's balance so the service can halt the reverse
 * direction before it runs dry.
 *
 * Arc pays gas in USDC rather than in a separate native token, so the account the service
 * spends from is the same account it monitors, which is the role the Stellar account plays
 * for XLM. The balance read here is the chain's native balance, reported at 18 decimals.
 *
 * That balance and the 6-decimal ERC-20 USDC that CCTP mints and burns are the same asset at
 * two precisions rather than two tokens. Verified on testnet: a native balance of
 * 18.99551755 reads as 18.995517 through the contract, the native figure truncated, and the
 * two move together. The floor is expressed in the native scale for that reason, since a
 * scale error here is a factor of a trillion and does not fail loudly.
 *
 * The signer wraps a viem WalletClient, which is what the SDK's ArcSigner type requires.
 * viem is therefore a direct dependency of this service, declared in package.json like
 * every other one it uses, rather than reached for through the SDK's transitive tree.
 */

import type { Chain, PublicClient } from "viem";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ArcSigner } from "@asctp/parabola";
import { ARC_MAINNET, arcMainnetChain, arcTestnetChain } from "@asctp/parabola";
import { formatFixed } from "./amounts.js";
import type { Network } from "./config.js";
import { UpstreamError } from "./errors.js";

export interface ArcServiceSigner {
  readonly signer: ArcSigner;
  readonly address: string;
}

const RPC_TIMEOUT_MS = 10_000;

export function arcChainFor(network: Network): Chain {
  return network === "mainnet" ? arcMainnetChain : arcTestnetChain;
}

/**
 * The SDK still ships rpc.testnet.arc.network, a host that no longer resolves. Arc now
 * serves testnet from rpc.testnet.arc.io, so that is the default here until the SDK is
 * updated. ARC_RPC_URL overrides it. The mainnet default stays with the SDK because its
 * replacement host has not been verified.
 */
export const ARC_TESTNET_RPC_URL = "https://rpc.testnet.arc.io";

export function arcRpcUrlFor(network: Network, override?: string): string {
  if (override) return override;
  return network === "mainnet" ? ARC_MAINNET.rpcUrl : ARC_TESTNET_RPC_URL;
}

/**
 * The scale Arc reports its native gas token at. Read from the chain definition rather
 * than hardcoded, because it is the number the configured floor is parsed against and a
 * wrong scale would put the halt at the wrong balance.
 */
export function arcNativeDecimals(network: Network): number {
  return arcChainFor(network).nativeCurrency.decimals;
}

export function buildArcServiceSigner(privateKey: string, network: Network, rpcUrl: string): ArcServiceSigner {
  let account: ReturnType<typeof privateKeyToAccount>;
  try {
    account = privateKeyToAccount(privateKey as `0x${string}`);
  } catch {
    // The parser message can echo part of the key, so it is deliberately not propagated
    // into an error that may reach a log.
    throw new Error("ARC_SECRET_KEY could not be parsed as an EVM private key");
  }

  const walletClient = createWalletClient({
    account,
    chain: arcChainFor(network),
    transport: http(rpcUrl, { timeout: RPC_TIMEOUT_MS }),
  });

  return { signer: { walletClient }, address: account.address };
}

/**
 * Returns the account's native balance in wei, which on Arc is the USDC that pays gas.
 * An account that does not exist reads as zero rather than erroring, which is the correct
 * reading for an EVM chain: the halt below the floor covers it either way.
 */
export async function fetchArcUsdcBalanceWei(
  address: string,
  network: Network,
  rpcUrl: string,
  client?: PublicClient,
): Promise<bigint> {
  const reader =
    client ?? createPublicClient({ chain: arcChainFor(network), transport: http(rpcUrl, { timeout: RPC_TIMEOUT_MS }) });
  try {
    return await reader.getBalance({ address: address as `0x${string}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(`Could not read the service USDC balance from Arc: ${message}`);
  }
}

/** Renders wei as a human USDC string, for status responses and log lines. */
export function weiToUsdc(wei: bigint, network: Network): string {
  return formatFixed(wei, arcNativeDecimals(network));
}
