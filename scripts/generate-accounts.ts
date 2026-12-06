/**
 * Generates the account set a full bidirectional run needs, writes the secrets to a
 * git-ignored env file, and prints a funding sheet containing only public addresses.
 *
 * Separate accounts are needed because the two sides of a CCTP transfer are paid for by
 * different parties. The service holds the two accounts it spends from, and the run needs a
 * separate funded source to produce each burn, plus a destination to receive it. Reusing one
 * account across roles would still transfer, but it would make the balance changes at the end
 * ambiguous, which is the one thing the run exists to check.
 *
 * Secrets are written to the env file and never to stdout, because stdout is a terminal
 * buffer and often a shell history or CI log.
 *
 * Usage:
 *   pnpm exec tsx scripts/generate-accounts.ts --network mainnet
 *   pnpm exec tsx scripts/generate-accounts.ts --network testnet --out .env --runners-only
 *
 * --runners-only keeps the service keys already in the file and refreshes only the burner and
 * recipient accounts, which is what a testnet run wants: the service keys there are funded
 * and replacing them would mean funding new ones.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Network } from "../src/config.js";
import { USDC_CLASSIC_ISSUER } from "./usdc.js";

/** The keys that exist only to produce burns and receive them, never to run the service. */
const RUNNER_KEYS = [
  "ARC_BURNER_PRIVATE_KEY",
  "STELLAR_BURNER_SECRET_KEY",
  "STELLAR_RECIPIENT_SECRET_KEY",
  "ARC_RECIPIENT_ADDRESS",
];

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

/** Replaces key's line if present, otherwise appends it, leaving every other line intact. */
function upsert(content: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  if (pattern.test(content)) return content.replace(pattern, line);
  if (content === "") return `${line}\n`;
  return content.endsWith("\n") ? `${content}${line}\n` : `${content}\n${line}\n`;
}

function parseEnv(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of content.split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(raw.trim());
    if (match?.[1] !== undefined) values.set(match[1], match[2] ?? "");
  }
  return values;
}

/** How each network is funded, which differs enough to be worth spelling out per account. */
function fundingNotes(network: Network): { arc: string; stellar: string } {
  return network === "testnet"
    ? {
        arc: "Testnet USDC on Arc comes from the Circle faucet at https://faucet.circle.com, or by\nsending from any Arc testnet account that already holds it.",
        stellar: 'Friendbot creates a testnet account and funds it with XLM:\n  curl "https://friendbot.stellar.org/?addr=<G...public key>"',
      }
    : {
        arc: "Fund each Arc account with native USDC. USDC is the chain's native token, so one send\ncovers both gas and the amount to burn.",
        stellar: "Send XLM from an exchange or wallet that supports Stellar mainnet.",
      };
}

function main(): void {
  const network = (readFlag("network") ?? "mainnet") as Network;
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error(`--network must be mainnet or testnet, got ${network}`);
  }
  const out = readFlag("out") ?? `.env.${network}`;
  const runnersOnly = process.argv.includes("--runners-only");
  const force = process.argv.includes("--force");
  const exists = existsSync(out);

  if (exists && !runnersOnly && !force) {
    throw new Error(`${out} already exists. Pass --force to overwrite it, or --runners-only to keep its service keys.`);
  }
  if (runnersOnly && !exists) {
    throw new Error(`${out} does not exist, so there are no service keys to keep. Drop --runners-only.`);
  }

  const arcBurnerKey = generatePrivateKey();
  const arcRecipientKey = generatePrivateKey();
  const stellarBurner = Keypair.random();
  const stellarRecipient = Keypair.random();
  const arcBurner = privateKeyToAccount(arcBurnerKey);
  const arcRecipient = privateKeyToAccount(arcRecipientKey);

  const runnerValues: Record<string, string> = {
    ARC_BURNER_PRIVATE_KEY: arcBurnerKey,
    STELLAR_BURNER_SECRET_KEY: stellarBurner.secret(),
    STELLAR_RECIPIENT_SECRET_KEY: stellarRecipient.secret(),
    ARC_RECIPIENT_ADDRESS: arcRecipient.address,
  };

  if (runnersOnly) {
    let content = readFileSync(out, "utf8");
    for (const key of RUNNER_KEYS) content = upsert(content, key, runnerValues[key]!);
    writeFileSync(out, content, { mode: 0o600 });
  } else {
    const env = [
      "# Generated by scripts/generate-accounts.ts. Git-ignored. Holds live secrets.",
      "#",
      "# The service spends from STELLAR_SECRET_KEY and ARC_SECRET_KEY. The burner keys exist",
      "# only to produce the burns this run completes, and hold no role in the service itself.",
      "",
      "# --- The service ---",
      `STELLAR_SECRET_KEY=${Keypair.random().secret()}`,
      `ARC_SECRET_KEY=${generatePrivateKey()}`,
      `NETWORK=${network}`,
      `DATABASE_PATH=onderhaus-${network}.db`,
      "",
      "# A one-off run does not need a dedicated provider, but the shared mainnet default is",
      "# rate limited. Point this at your own Soroban RPC if you have one.",
      "STELLAR_RPC_URL=",
      "ARC_RPC_URL=",
      "",
      "# Floors are set low so a lightly funded run does not halt itself mid-flight. Raise them",
      "# to the real operating thresholds before serving anyone.",
      "XLM_LOW_BALANCE_FLOOR=0.5",
      "USDC_LOW_BALANCE_FLOOR=0.2",
      "",
      "# --- The burn harness ---",
      ...RUNNER_KEYS.map((key) => `${key}=${runnerValues[key]}`),
      "",
    ].join("\n");
    writeFileSync(out, env, { mode: 0o600 });
  }

  // Read back what is now on disk, so the sheet describes the real files rather than the
  // intent, and the service addresses are shown even when --runners-only left them alone.
  const values = parseEnv(readFileSync(out, "utf8"));
  const serviceStellar = Keypair.fromSecret(required(values, "STELLAR_SECRET_KEY")).publicKey();
  const serviceArc = privateKeyToAccount(required(values, "ARC_SECRET_KEY") as `0x${string}`).address;
  const notes = fundingNotes(network);

  process.stdout.write(
    [
      "",
      `Wrote ${out}. Only public addresses are shown here.`,
      "",
      `Fund on Arc (${network})`,
      notes.arc,
      "",
      `  service Arc account   ${serviceArc}`,
      "                        about 2 native USDC to pay that chain's gas",
      "",
      `  Arc burner            ${arcBurner.address}`,
      "                        about 5 native USDC to burn for arc to stellar",
      "",
      `  Arc recipient         ${arcRecipient.address}`,
      "                        nothing. An Arc address receives USDC with no setup",
      "",
      `Fund on Stellar (${network})`,
      notes.stellar,
      "",
      `  service Stellar       ${serviceStellar}`,
      "                        about 3 XLM to pay the mint fee",
      "",
      `  Stellar burner        ${stellarBurner.publicKey()}`,
      "                        about 2 XLM, and about 5 USDC to burn for stellar to arc",
      "",
      `  Stellar recipient     ${stellarRecipient.publicKey()}`,
      "                        about 1.5 XLM, receives the arc to stellar mint",
      "",
      `The trustline the two Stellar USDC accounts need is  USDC:${USDC_CLASSIC_ISSUER[network]}`,
      `Add it with:  pnpm exec tsx scripts/stellar-trustline.ts --env STELLAR_BURNER_SECRET_KEY --network ${network}`,
      "",
      "A trustline can only be added once the account holds XLM.",
      "",
    ].join("\n"),
  );
}

function required(values: Map<string, string>, key: string): string {
  const value = values.get(key)?.trim();
  if (!value) throw new Error(`${key} is missing from the env file.`);
  return value;
}

try {
  main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
