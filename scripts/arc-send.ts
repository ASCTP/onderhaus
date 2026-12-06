/**
 * Sends native USDC from one Arc account to another. USDC is Arc's native token, so this is
 * a plain value transfer rather than an ERC-20 call, and the amount is scaled at the chain's
 * 18 decimals rather than the 6 the CCTP contract uses.
 *
 * This exists to fund testnet burners from an account that already holds USDC, since Arc has
 * no Friendbot and the Circle faucet is a manual step. It is not part of the service.
 *
 * Usage:
 *   pnpm exec tsx scripts/arc-send.ts --from-env ARC_SECRET_KEY --to 0x... --amount 5 --network testnet
 *   pnpm exec tsx scripts/arc-send.ts --from-env ARC_SECRET_KEY --to 0x... --amount 5 --network mainnet --yes
 */

import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { applyEnvFile } from "../src/env-file.js";
import { arcChainFor, arcNativeDecimals, arcRpcUrlFor } from "../src/arc.js";
import type { Network } from "../src/config.js";

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

async function main(): Promise<void> {
  applyEnvFile(readFlag("env-file") ?? ".env");

  const network = (readFlag("network") ?? process.env.NETWORK?.trim() ?? "testnet") as Network;
  const fromEnv = readFlag("from-env");
  const to = readFlag("to");
  const amount = readFlag("amount");
  if (!fromEnv || !to || !amount) {
    throw new Error("Provide --from-env, --to, and --amount.");
  }
  const key = process.env[fromEnv]?.trim();
  if (!key) throw new Error(`${fromEnv} is not set in the loaded env file.`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error(`--to must be an Arc address, got ${to}`);

  if (network === "mainnet" && !process.argv.includes("--yes")) {
    process.stdout.write(
      `\nThis would send ${amount} USDC on mainnet to ${to}.\nRe-run with --yes to proceed.\n\n`,
    );
    process.exitCode = 1;
    return;
  }

  const account = privateKeyToAccount(key as `0x${string}`);
  const rpcUrl = arcRpcUrlFor(network, process.env.ARC_RPC_URL);
  const chain = arcChainFor(network);
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const reader = createPublicClient({ chain, transport: http(rpcUrl) });

  const value = parseUnits(amount, arcNativeDecimals(network));
  process.stdout.write(`\nSending ${amount} USDC from ${account.address} to ${to} on ${network}\n`);

  const hash = await wallet.sendTransaction({ to: to as `0x${string}`, value });
  const receipt = await reader.waitForTransactionReceipt({ hash });

  process.stdout.write(
    [
      "",
      `  tx:      ${hash}`,
      `  status:  ${receipt.status}`,
      `  block:   ${receipt.blockNumber}`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
