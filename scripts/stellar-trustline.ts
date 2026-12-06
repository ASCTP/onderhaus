/**
 * Adds the USDC trustline a Stellar account needs before it can hold or receive USDC.
 *
 * A Stellar account that has never held USDC cannot be paid it, and the paymaster refuses
 * such a recipient up front rather than burning on the source chain and stranding the funds
 * at the forwarder. Parabola cannot establish the trustline for an arbitrary recipient,
 * since it holds no signing relationship with them, so for a test recipient the operator
 * does it here. On mainnet the same step is the recipient's own responsibility.
 *
 * The asset is Circle's USDC, identified by its issuer rather than by code alone, since any
 * account can issue an asset called USDC.
 *
 * Usage:
 *   pnpm exec tsx scripts/stellar-trustline.ts --secret S...
 *   pnpm exec tsx scripts/stellar-trustline.ts --env STELLAR_RECIPIENT_SECRET_KEY
 *
 * The second form reads the key from an env file, which defaults to .env.mainnet. Override
 * it with --env-file, and the network follows NETWORK in that file unless --network is given.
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
  // Loaded before anything reads process.env, so --env can name a variable held in the file.
  applyEnvFile(readFlag("env-file") ?? ".env.mainnet");

  const network = (readFlag("network") ?? process.env.NETWORK?.trim() ?? "mainnet") as Network;
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error(`--network must be mainnet or testnet, got ${network}`);
  }

  const secret = readFlag("secret");
  const envName = readFlag("env");
  const resolved = secret ?? (envName ? process.env[envName]?.trim() : undefined);
  if (!resolved) {
    throw new Error("Provide --secret S... or --env VARNAME holding a Stellar secret key.");
  }

  const keypair = Keypair.fromSecret(resolved);
  const publicKey = keypair.publicKey();
  const asset = new Asset("USDC", USDC_CLASSIC_ISSUER[network]);
  const server = new Horizon.Server(horizonUrlFor(network));

  let account;
  try {
    account = await server.loadAccount(publicKey);
  } catch {
    throw new Error(
      `${publicKey} does not exist on ${network} yet. A trustline needs an existing account, so fund it with XLM first.`,
    );
  }
  const existing = account.balances.find(
    (balance) => "asset_code" in balance && balance.asset_code === "USDC" && balance.asset_issuer === USDC_CLASSIC_ISSUER[network],
  );
  if (existing) {
    process.stdout.write(`${publicKey} already holds the USDC trustline. Nothing to do.\n`);
    return;
  }

  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE[network],
  })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(60)
    .build();
  transaction.sign(keypair);

  const result = await server.submitTransaction(transaction);
  process.stdout.write(
    [
      "",
      `Added the USDC trustline for ${publicKey} on ${network}.`,
      `  asset:      USDC:${USDC_CLASSIC_ISSUER[network]}`,
      `  tx hash:    ${result.hash}`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  // The exit code is set rather than forced, so the Horizon client's sockets close before the
  // loop ends instead of being torn down mid-close, which is noisy on Windows.
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
