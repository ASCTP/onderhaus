/**
 * Sends classic USDC between two Stellar accounts.
 *
 * Testnet Arc has no Friendbot and testnet Stellar USDC has no automated faucet, so the only
 * way to put a burnable USDC balance on a Stellar account is to move it there from an account
 * that already holds some. That is what this does, and it is why the run mints arc to stellar
 * before it can burn stellar to arc.
 *
 * Both accounts need a USDC trustline already, which scripts/stellar-trustline.ts adds.
 *
 * Usage:
 *   pnpm exec tsx scripts/stellar-send.ts --from-env STELLAR_RECIPIENT_SECRET_KEY --to G... --amount 1
 *   pnpm exec tsx scripts/stellar-send.ts --from-env STELLAR_RECIPIENT_SECRET_KEY --to G... --amount 1 --network mainnet --yes
 */

import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { applyEnvFile } from "../src/env-file.js";
import { horizonUrlFor } from "../src/stellar.js";
import type { Network } from "../src/config.js";
import { USDC_CLASSIC_ISSUER } from "./usdc.js";

const PASSPHRASE: Record<Network, string> = {
  mainnet: Networks.PUBLIC,
  testnet: Networks.TESTNET,
};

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
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error(`--network must be mainnet or testnet, got ${network}`);
  }

  const fromEnv = readFlag("from-env");
  const to = readFlag("to");
  const amount = readFlag("amount");
  if (!fromEnv || !to || !amount) {
    throw new Error("Provide --from-env, --to, and --amount.");
  }
  const secret = process.env[fromEnv]?.trim();
  if (!secret) throw new Error(`${fromEnv} is not set in the loaded env file.`);

  if (network === "mainnet" && !process.argv.includes("--yes")) {
    process.stdout.write(
      `\nThis would send ${amount} USDC on mainnet to ${to}.\nRe-run with --yes to proceed.\n\n`,
    );
    process.exitCode = 1;
    return;
  }

  const keypair = Keypair.fromSecret(secret);
  const asset = new Asset("USDC", USDC_CLASSIC_ISSUER[network]);
  const server = new Horizon.Server(horizonUrlFor(network));

  const source = await server.loadAccount(keypair.publicKey());
  const transaction = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE[network],
  })
    .addOperation(Operation.payment({ destination: to, asset, amount }))
    .setTimeout(60)
    .build();
  transaction.sign(keypair);

  process.stdout.write(`\nSending ${amount} USDC from ${keypair.publicKey()} to ${to} on ${network}\n`);
  const result = await server.submitTransaction(transaction);

  process.stdout.write(
    [
      "",
      `  tx hash:  ${result.hash}`,
      `  ledger:   ${result.ledger}`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  // Set rather than forced, so the Horizon client's sockets close before the loop ends.
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
