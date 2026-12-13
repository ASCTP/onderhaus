/**
 * Seeds the public dashboard with real testnet activity. It burns USDC on Arc testnet toward
 * the settlement contract N times, then relays each burn through the same SettlementRelayer
 * the HTTP endpoint uses. The indexer picks the settlements up from the contract events, so
 * this script never writes to the database.
 *
 * Every burn hash is appended to a log file the moment the burn is submitted. A burn is a
 * Circle-attested message that cannot be undone, so losing the hash is the one failure to
 * avoid. If the relay phase fails or is interrupted, relay the logged hashes with --resume,
 * which skips the burn phase. A burn that was already settled is refused harmlessly.
 *
 * Usage:
 *   pnpm exec tsx scripts/seed-settlements.ts --contract C... --count 10
 *   pnpm exec tsx scripts/seed-settlements.ts --contract C... --resume
 *   pnpm exec tsx scripts/seed-settlements.ts --contract C... --count 1 --burn-only
 *
 * --ramp-seconds N burns with a fee ramp of N seconds instead of a flat fee, and the relay phase
 * waits until the ramp pays the relayer at least the payout floor.
 * --burn-only stops after the burns and prints their hashes, to hand to another relayer such
 * as the HTTP endpoint.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { ARC_TESTNET, STELLAR_TESTNET, arcTestnetChain } from "@asctp/parabola";
import { createPublicClient, createWalletClient, erc20Abi, http, pad, toHex } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { formatFixed, parseFixed } from "../src/amounts.js";
import { arcRpcUrlFor } from "../src/arc.js";
import { applyEnvFile } from "../src/env-file.js";
import { buildSettlementHook } from "../src/hook.js";
import { PaymasterError } from "../src/errors.js";
import { withReadRetries } from "../src/retry.js";
import { SettlementRelayer } from "../src/relay-service.js";
import { resolveSourceChains } from "../src/source-chains.js";
import { StellarRelayBackend } from "../src/stellar-relay-backend.js";

const ARC_DOMAIN = 26;
const STELLAR_DOMAIN = 27;
const FINALITY_STANDARD = 2000;
const USDC_DECIMALS = 7;
const DEFAULT_LOG = "seed-burns.log";

const tokenMessengerAbi = [
  {
    type: "function",
    name: "depositForBurnWithHook",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "destinationDomain", type: "uint32" },
      { name: "mintRecipient", type: "bytes32" },
      { name: "burnToken", type: "address" },
      { name: "destinationCaller", type: "bytes32" },
      { name: "maxFee", type: "uint256" },
      { name: "minFinalityThreshold", type: "uint32" },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set in the loaded env file.`);
  return value;
}

function addressBytes32(address: string): Hex {
  const raw = StrKey.isValidContract(address)
    ? StrKey.decodeContract(address)
    : StrKey.decodeEd25519PublicKey(address);
  return pad(toHex(raw), { size: 32 });
}

function readLoggedBurns(path: string): string[] {
  if (!existsSync(path)) return [];
  const hashes = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((hash) => /^0x[0-9a-fA-F]{64}$/.test(hash))
    .map((hash) => hash.toLowerCase());
  return [...new Set(hashes)];
}

async function burnAll(
  contractId: string,
  count: number,
  logPath: string,
  maxFeeBps: number,
  usdcContract: string,
): Promise<string[]> {
  const amount = parseFixed(readFlag("amount") ?? "0.2", ARC_TESTNET.usdcDecimals, "Burn amount");
  const fee = parseFixed(readFlag("fee") ?? "0.01", USDC_DECIMALS, "Settlement fee");
  const recipient =
    readFlag("recipient") ?? Keypair.fromSecret(requiredEnv("STELLAR_BURNER_SECRET_KEY")).publicKey();
  // Built and checked before anything is burned. A hook the contract would reject cannot be
  // completed later, so the ceiling and the recipient are validated against the live contract.
  const rampSeconds = Number(readFlag("ramp-seconds") ?? "0");
  if (!Number.isInteger(rampSeconds) || rampSeconds < 0) {
    throw new Error("--ramp-seconds must be a non-negative integer");
  }
  const hookData = toHex(
    buildSettlementHook({
      recipient,
      ...(rampSeconds > 0
        ? { ramp: { maxFee: fee, start: BigInt(Math.floor(Date.now() / 1000)), durationSecs: rampSeconds } }
        : { fee }),
      burn: { amount, sourceDecimals: ARC_TESTNET.usdcDecimals, maxFeeBps },
      disallowRecipients: [contractId, usdcContract],
    }),
  );

  const account = privateKeyToAccount(requiredEnv("ARC_BURNER_PRIVATE_KEY") as Hex);
  const transport = http(arcRpcUrlFor("testnet", process.env.ARC_RPC_URL));
  const wallet = createWalletClient({ account, chain: arcTestnetChain, transport });
  const reader = createPublicClient({ chain: arcTestnetChain, transport });

  const balance = await reader.readContract({
    address: ARC_TESTNET.usdc,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account.address],
  });
  const needed = amount * BigInt(count);
  if (balance < needed) {
    throw new Error(
      `The burner holds ${formatFixed(balance, ARC_TESTNET.usdcDecimals)} USDC and ${count} burns of ${formatFixed(amount, ARC_TESTNET.usdcDecimals)} need ${formatFixed(needed, ARC_TESTNET.usdcDecimals)}.`,
    );
  }

  const approveHash = await wallet.writeContract({
    account,
    chain: arcTestnetChain,
    address: ARC_TESTNET.usdc,
    abi: erc20Abi,
    functionName: "approve",
    args: [ARC_TESTNET.tokenMessengerV2, needed],
  });
  const approval = await reader.waitForTransactionReceipt({ hash: approveHash });
  if (approval.status !== "success") throw new Error(`USDC approval failed: ${approveHash}`);

  const hashes: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const burnHash = await wallet.writeContract({
      account,
      chain: arcTestnetChain,
      address: ARC_TESTNET.tokenMessengerV2,
      abi: tokenMessengerAbi,
      functionName: "depositForBurnWithHook",
      args: [
        amount,
        STELLAR_DOMAIN,
        addressBytes32(contractId),
        ARC_TESTNET.usdc,
        addressBytes32(contractId),
        0n,
        FINALITY_STANDARD,
        hookData,
      ],
    });
    // Logged before the receipt wait, so an interrupted run still keeps the hash.
    appendFileSync(logPath, `${burnHash} submitted\n`);
    const receipt = await reader.waitForTransactionReceipt({ hash: burnHash });
    if (receipt.status !== "success") {
      process.stderr.write(`Burn ${i} reverted: ${burnHash}\n`);
      continue;
    }
    hashes.push(burnHash);
    process.stdout.write(`Burn ${i}/${count}: ${burnHash}\n`);
  }
  return hashes;
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.testnet";
  if (!applyEnvFile(envFile)) throw new Error(`Could not read ${envFile}`);
  const network = process.env.NETWORK?.trim() ?? "testnet";
  if (network !== "testnet") throw new Error(`Seeding runs on testnet only, got ${network}`);

  const contractId = readFlag("contract");
  if (!contractId) throw new Error("--contract is required");
  const logPath = readFlag("log") ?? DEFAULT_LOG;
  const resume = process.argv.includes("--resume");
  const count = Number(readFlag("count") ?? "5");
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error("--count must be an integer from 1 to 100");
  }

  const keypair = Keypair.fromSecret(requiredEnv(readFlag("relayer-key-env") ?? "STELLAR_BURNER_SECRET_KEY"));
  const backend = new StellarRelayBackend({
    contractId,
    keypair,
    rpcUrl: process.env.STELLAR_RPC_URL?.trim() || STELLAR_TESTNET.sorobanRpcUrl,
  });

  let pending: string[];
  if (resume) {
    pending = readLoggedBurns(logPath);
  } else {
    const contractConfig = await withReadRetries(() => backend.readConfig(), 3, 500);
    pending = await burnAll(contractId, count, logPath, contractConfig.max_fee_bps, contractConfig.usdc);
  }
  if (pending.length === 0) throw new Error(resume ? `No burn hashes found in ${logPath}` : "No burns landed.");
  if (process.argv.includes("--burn-only")) {
    process.stdout.write(`\nBurns ready to relay:\n${pending.join("\n")}\n`);
    return;
  }

  const relayer = new SettlementRelayer({
    backend,
    sourceChains: resolveSourceChains([ARC_DOMAIN]),
    minPayoutUnits: parseFixed(readFlag("min-payout") ?? "0.005", USDC_DECIMALS, "Minimum payout"),
    xlmFloorStroops: 0n,
    pollIntervalMs: 5_000,
    pollTimeoutMs: 600_000,
  });

  let settled = 0;
  let failed = 0;
  for (const hash of pending) {
    try {
      // A fee ramp pays the relayer nothing at first, so wait until its share clears the floor.
      const first = await relayer.quote(hash, ARC_DOMAIN);
      if (first.profitableAt !== undefined) {
        const waitMs = Number(first.profitableAt) * 1000 - Date.now();
        if (waitMs > 0) {
          process.stdout.write(`Waiting ${Math.ceil(waitMs / 1000)}s for the fee ramp of ${hash} to clear the payout floor.\n`);
          await new Promise((resolve) => setTimeout(resolve, waitMs + 2_000));
        }
      }
      const result = await relayer.settle(await relayer.quote(hash, ARC_DOMAIN));
      settled += 1;
      process.stdout.write(`Settled ${hash} in ${result.txHash}\n`);
    } catch (err) {
      failed += 1;
      const detail = err instanceof PaymasterError ? `${err.code}: ${err.message}` : String(err);
      process.stderr.write(`Could not settle ${hash}: ${detail}\n`);
    }
  }

  process.stdout.write(`\nSettled ${settled} of ${pending.length}.\n`);
  if (failed > 0) {
    process.stdout.write(`Retry the rest with --resume.\n`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n${message}\n`);
  process.exitCode = 1;
});
