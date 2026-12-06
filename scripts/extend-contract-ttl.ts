/**
 * Extends the storage lifetime of a Soroban contract on testnet.
 *
 * Soroban archives contract storage when its time to live runs out, and an archived contract
 * cannot be called until it is restored. The contract instance and its code are separate
 * ledger entries with separate lifetimes, so this extends both. Anyone can pay for the
 * extension, and it changes nothing about the contract.
 *
 * Usage:
 *   pnpm exec tsx scripts/extend-contract-ttl.ts --contract C... [--ledgers 535680]
 *     [--env-file .env.testnet] [--payer-key-env STELLAR_BURNER_SECRET_KEY]
 *
 * --ledgers is how many ledgers from now each entry should live. A ledger closes about every
 * five seconds, so the default of 535680 is about 31 days.
 */

import {
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "@asctp/parabola";
import { applyEnvFile } from "../src/env-file.js";
import { withReadRetries } from "../src/retry.js";

const DEFAULT_LEDGERS = 535_680;
const SECONDS_PER_LEDGER = 5;

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set in the loaded env file.`);
  return value;
}

async function latestLedger(): Promise<number> {
  // Read over raw JSON-RPC because the SDK's ledger header parser can lag a protocol upgrade.
  const response = await fetch(STELLAR_TESTNET.sorobanRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
  });
  const body = (await response.json()) as { result?: { sequence?: number } };
  if (typeof body.result?.sequence !== "number") throw new Error("Could not read the latest ledger.");
  return body.result.sequence;
}

async function remaining(server: rpc.Server, keys: xdr.LedgerKey[]): Promise<number> {
  const response = await withReadRetries(() => server.getLedgerEntries(...keys), 4, 1500);
  const live = response.entries.map((entry) => entry.liveUntilLedgerSeq ?? 0);
  if (live.length !== keys.length) throw new Error("A contract entry is missing, so it may already be archived.");
  return Math.min(...live);
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.testnet";
  if (!applyEnvFile(envFile)) throw new Error(`Could not read ${envFile}`);
  const network = process.env.NETWORK?.trim() ?? "testnet";
  if (network !== "testnet") throw new Error(`This script runs on testnet only, got ${network}`);

  const contractId = readFlag("contract");
  if (!contractId) throw new Error("--contract is required");
  const ledgers = Number(readFlag("ledgers") ?? DEFAULT_LEDGERS);
  if (!Number.isInteger(ledgers) || ledgers <= 0) throw new Error("--ledgers must be a positive integer");

  const payer = Keypair.fromSecret(requiredEnv(readFlag("payer-key-env") ?? "STELLAR_BURNER_SECRET_KEY"));
  const server = new rpc.Server(STELLAR_TESTNET.sorobanRpcUrl);

  const instanceKey = new Contract(contractId).getFootprint();
  const instanceEntry = await withReadRetries(() => server.getLedgerEntries(instanceKey), 4, 1500);
  const instance = instanceEntry.entries[0]?.val.contractData().val().instance();
  if (!instance) throw new Error(`No contract instance found for ${contractId}. It may be archived or never deployed.`);
  const codeKey = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: instance.executable().wasmHash() }),
  );
  const keys = [instanceKey, codeKey];

  const now = await latestLedger();
  const before = await remaining(server, keys);
  process.stdout.write(`Before: ${(((before - now) * SECONDS_PER_LEDGER) / 86_400).toFixed(1)} days left\n`);

  const account = await withReadRetries(() => server.getAccount(payer.publicKey()), 4, 1500);
  const transaction = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: STELLAR_TESTNET.networkPassphrase,
    sorobanData: new SorobanDataBuilder().setReadOnly(keys).build(),
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
    .setTimeout(180)
    .build();
  const prepared = await server.prepareTransaction(transaction);
  prepared.sign(payer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING") throw new Error(`Submission failed: ${JSON.stringify(sent)}`);

  const deadline = Date.now() + 120_000;
  for (;;) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === "SUCCESS") break;
    if (result.status === "FAILED") throw new Error(`Transaction ${sent.hash} failed`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${sent.hash}`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  const after = await remaining(server, keys);
  process.stdout.write(
    [
      `Transaction:    ${sent.hash}`,
      `After:          ${(((after - now) * SECONDS_PER_LEDGER) / 86_400).toFixed(1)} days left`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n${message}\n`);
  process.exitCode = 1;
});
