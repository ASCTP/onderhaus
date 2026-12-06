/**
 * Read-only readiness check for a run. It derives every account from the env file, reads
 * each balance from the chain, and reports which side of the run is funded and which is not.
 *
 * Nothing here spends anything, so it is safe to run repeatedly while funds are arriving.
 * The same questions it answers are the ones the service answers at boot, but this asks them
 * for all six accounts at once, including the burners the service knows nothing about.
 *
 * Usage: pnpm exec tsx scripts/preflight.ts [--env-file .env.mainnet]
 */

import { checkStellarRecipientReady } from "@asctp/parabola";
import { Keypair } from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { applyEnvFile } from "../src/env-file.js";
import { fetchXlmBalanceStroops, stroopsToXlm } from "../src/stellar.js";
import { arcRpcUrlFor, fetchArcUsdcBalanceWei, weiToUsdc } from "../src/arc.js";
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

async function stellarBalance(publicKey: string, network: Network): Promise<string> {
  try {
    return `${stroopsToXlm(await fetchXlmBalanceStroops(publicKey, network))} XLM`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return message.includes("does not exist") ? "not funded (account does not exist)" : `unreadable: ${message}`;
  }
}

async function arcBalance(address: string, network: Network, rpcUrl: string): Promise<string> {
  try {
    return `${weiToUsdc(await fetchArcUsdcBalanceWei(address, network, rpcUrl), network)} USDC`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `unreadable: ${message}`;
  }
}

async function trustline(publicKey: string, network: Network, rpcUrl: string | undefined): Promise<string> {
  try {
    const status = await checkStellarRecipientReady(publicKey, network, rpcUrl);
    if (!status.exists) return "no account";
    return status.hasTrustline ? "has USDC trustline" : "MISSING USDC trustline";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `unreadable: ${message}`;
  }
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.mainnet";
  if (!applyEnvFile(envFile)) {
    throw new Error(`Could not read ${envFile}. Generate it with scripts/generate-accounts.ts.`);
  }

  const network = (process.env.NETWORK?.trim() ?? "mainnet") as Network;
  const rpcUrl = process.env.STELLAR_RPC_URL?.trim() || undefined;
  const arcRpcUrl = arcRpcUrlFor(network, process.env.ARC_RPC_URL);

  const serviceStellar = Keypair.fromSecret(required("STELLAR_SECRET_KEY"));
  const stellarBurner = Keypair.fromSecret(required("STELLAR_BURNER_SECRET_KEY"));
  const stellarRecipient = Keypair.fromSecret(required("STELLAR_RECIPIENT_SECRET_KEY"));
  const serviceArc = privateKeyToAccount(required("ARC_SECRET_KEY") as `0x${string}`).address;
  const arcBurner = privateKeyToAccount(required("ARC_BURNER_PRIVATE_KEY") as `0x${string}`).address;
  const arcRecipient = required("ARC_RECIPIENT_ADDRESS");

  const rows: [string, string, string][] = [
    ["service Stellar (pays XLM)", serviceStellar.publicKey(), await stellarBalance(serviceStellar.publicKey(), network)],
    ["service Arc (pays gas)", serviceArc, await arcBalance(serviceArc, network, arcRpcUrl)],
    ["Stellar burner", stellarBurner.publicKey(), await stellarBalance(stellarBurner.publicKey(), network)],
    ["Stellar recipient", stellarRecipient.publicKey(), await stellarBalance(stellarRecipient.publicKey(), network)],
    ["Arc burner", arcBurner, await arcBalance(arcBurner, network, arcRpcUrl)],
    ["Arc recipient", arcRecipient, "needs nothing on Arc"],
  ];

  const width = Math.max(...rows.map((row) => row[0].length));
  const lines = rows.map(([role, address, balance]) => `  ${role.padEnd(width)}  ${address}\n  ${"".padEnd(width)}  ${balance}`);

  process.stdout.write(
    [
      "",
      `Preflight on ${network}. Balances read live, nothing spent.`,
      "",
      ...lines,
      "",
      `Trustlines`,
      `  Stellar burner      ${await trustline(stellarBurner.publicKey(), network, rpcUrl)}`,
      `  Stellar recipient   ${await trustline(stellarRecipient.publicKey(), network, rpcUrl)}`,
      "",
    ].join("\n"),
  );
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set in the loaded env file.`);
  return value;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
