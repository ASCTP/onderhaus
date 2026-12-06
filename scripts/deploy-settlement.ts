/**
 * Deploys the settlement contract to Stellar testnet.
 *
 * The constructor fixes the contract's terms for its whole life: the treasury, the maximum
 * fee a burn may carry, and the share of each fee paid to the relayer. There is no admin
 * surface, so changing any of them means deploying a new contract. The CCTP contract
 * addresses are pinned from the SDK's testnet constants.
 *
 * Build the wasm first:
 *   cd contracts && cargo build --release --target wasm32v1-none -p onderhaus-settlement
 *
 * Usage:
 *   pnpm exec tsx scripts/deploy-settlement.ts [--env-file .env.testnet]
 *     [--wasm contracts/target/wasm32v1-none/release/onderhaus_settlement.wasm]
 *     [--treasury G...] [--max-fee-bps 500] [--relayer-bps 7000]
 *     [--deployer-key-env STELLAR_BURNER_SECRET_KEY]
 *
 * Without --treasury, the public key of STELLAR_RECIPIENT_SECRET_KEY is used.
 *
 * Prints the contract id. Use it as SETTLEMENT_CONTRACT_ID and RELAYER_CONTRACT_ID.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "@asctp/parabola";
import { applyEnvFile } from "../src/env-file.js";
import { withReadRetries } from "../src/retry.js";

// Circle's MessageTransmitter on Stellar testnet.
const MESSAGE_TRANSMITTER = "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY";
const DEFAULT_WASM_PATH = "contracts/target/wasm32v1-none/release/onderhaus_settlement.wasm";
const STELLAR_FEE = "1000000";

interface Submitted {
  response: rpc.Api.GetTransactionResponse;
  hash: string;
}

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

function basisPoints(name: string, fallback: string): number {
  const value = Number(readFlag(name) ?? fallback);
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error(`--${name} must be an integer between 0 and 10000`);
  }
  return value;
}

async function waitForStellar(server: rpc.Server, hash: string): Promise<rpc.Api.GetTransactionResponse> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const transaction = await server.getTransaction(hash);
    if (transaction.status === "SUCCESS") return transaction;
    if (transaction.status === "FAILED") throw new Error(`Stellar transaction ${hash} failed`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
  }
  throw new Error(`Timed out waiting for Stellar transaction ${hash}`);
}

async function submit(server: rpc.Server, keypair: Keypair, operation: xdr.Operation): Promise<Submitted> {
  const account = await withReadRetries(() => server.getAccount(keypair.publicKey()), 3, 400);
  const transaction = new TransactionBuilder(account, {
    fee: STELLAR_FEE,
    networkPassphrase: STELLAR_TESTNET.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(180)
    .build();
  const prepared = await server.prepareTransaction(transaction);
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== "PENDING") {
    throw new Error(`Stellar submission failed: ${JSON.stringify(sent)}`);
  }
  const response = await waitForStellar(server, sent.hash);
  return { response, hash: sent.hash };
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.testnet";
  if (!applyEnvFile(envFile)) throw new Error(`Could not read ${envFile}`);
  const network = process.env.NETWORK?.trim() ?? "testnet";
  if (network !== "testnet") throw new Error(`This script deploys to testnet only, got ${network}`);

  const deployer = Keypair.fromSecret(requiredEnv(readFlag("deployer-key-env") ?? "STELLAR_BURNER_SECRET_KEY"));
  const treasury =
    readFlag("treasury") ?? Keypair.fromSecret(requiredEnv("STELLAR_RECIPIENT_SECRET_KEY")).publicKey();
  const maxFeeBps = basisPoints("max-fee-bps", "500");
  const relayerBps = basisPoints("relayer-bps", "7000");

  const wasm = readFileSync(resolve(readFlag("wasm") ?? DEFAULT_WASM_PATH));
  const server = new rpc.Server(STELLAR_TESTNET.sorobanRpcUrl);

  const upload = await submit(server, deployer, Operation.uploadContractWasm({ wasm }));
  const wasmHash = createHash("sha256").update(wasm).digest();
  const salt = createHash("sha256").update(`${Date.now()}-${Math.random()}`).digest();

  const deployed = await submit(
    server,
    deployer,
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      salt,
      constructorArgs: [
        Address.fromString(MESSAGE_TRANSMITTER).toScVal(),
        Address.fromString(STELLAR_TESTNET.tokenMessengerMinter).toScVal(),
        Address.fromString(STELLAR_TESTNET.usdc).toScVal(),
        Address.fromString(treasury).toScVal(),
        nativeToScVal(maxFeeBps, { type: "u32" }),
        nativeToScVal(relayerBps, { type: "u32" }),
      ],
    }),
  );

  if (deployed.response.status !== "SUCCESS" || !deployed.response.returnValue) {
    throw new Error("Deployment did not return a contract address");
  }
  const contractId = Address.fromScVal(deployed.response.returnValue).toString();

  process.stdout.write(
    [
      "",
      `Wasm hash:      ${wasmHash.toString("hex")}`,
      `Upload tx:      ${upload.hash}`,
      `Deploy tx:      ${deployed.hash}`,
      `Contract:       ${contractId}`,
      `Treasury:       ${treasury}`,
      `Max fee:        ${maxFeeBps} bps`,
      `Relayer share:  ${relayerBps} bps`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n${message}\n`);
  process.exitCode = 1;
});
