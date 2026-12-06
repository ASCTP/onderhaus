/**
 * Completes a burn that was left pending, without going through the paymaster.
 *
 * This exists because recovery must not depend on the thing being tested. If the service is
 * down, misconfigured, or simply not what you want to use, a burn that landed is still a
 * Circle-attested message and anyone can finish it. The paymaster is one such completer; this
 * is another, and it is the one that still works when the paymaster is the reason things went
 * wrong.
 *
 * The destination signer pays the mint's gas on the destination chain, so it needs XLM when
 * settling on Stellar and native USDC when settling on Arc. It does not have to be the
 * recipient, only an account that can pay.
 *
 * The attestation wait is bounded well below the SDK's five minute default, so a hash that
 * Circle has not attested fails fast instead of holding the terminal. Raise it with
 * --poll-timeout when completing a burn that is known to be young.
 *
 * Usage:
 *   pnpm exec tsx scripts/recover.ts --from arc --to stellar --burn 0x... --dest-key-env STELLAR_RECIPIENT_SECRET_KEY
 *   pnpm exec tsx scripts/recover.ts --from stellar --to arc --burn a1b2... --dest-key-env ARC_SECRET_KEY
 */

import { completeMint } from "@asctp/parabola";
import type { ChainId } from "@asctp/parabola";
import { applyEnvFile } from "../src/env-file.js";
import { buildServiceSigner } from "../src/stellar.js";
import { arcRpcUrlFor, buildArcServiceSigner } from "../src/arc.js";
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

function positiveFlag(name: string, fallback: number): number {
  const raw = readFlag(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer of milliseconds`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.mainnet";
  if (!applyEnvFile(envFile)) {
    throw new Error(`Could not read ${envFile}.`);
  }

  const network = (readFlag("network") ?? process.env.NETWORK?.trim() ?? "mainnet") as Network;
  const from = readFlag("from") as ChainId | undefined;
  const to = readFlag("to") as ChainId | undefined;
  const burn = readFlag("burn");
  if (!from || !to || !burn) {
    throw new Error("Provide --from, --to, and --burn.");
  }

  const keyEnv = readFlag("dest-key-env");
  const key = keyEnv ? process.env[keyEnv]?.trim() : undefined;
  if (!key) {
    throw new Error(
      `--dest-key-env must name a variable holding the destination-chain key, for example ${
        to === "arc" ? "ARC_SECRET_KEY" : "STELLAR_RECIPIENT_SECRET_KEY"
      }.`,
    );
  }

  const pollInterval = positiveFlag("poll-interval", 3_000);
  const pollTimeout = positiveFlag("poll-timeout", 30_000);

  // The signer is native to the destination chain: completing pays gas there, which the
  // source-chain key cannot do.
  const signer =
    to === "arc"
      ? buildArcServiceSigner(key, network, arcRpcUrlFor(network, process.env.ARC_RPC_URL)).signer
      : buildServiceSigner(key).signer;

  process.stdout.write(`\nCompleting ${from} -> ${to} on ${network} for burn ${burn}\n`);

  const result = await completeMint({
    from,
    to,
    burnTxHash: burn,
    signer,
    network,
    stellarRpcUrl: process.env.STELLAR_RPC_URL?.trim() || undefined,
    pollInterval,
    pollTimeout,
  });

  process.stdout.write(
    ["", `mintTxHash:      ${result.mintTxHash}`, `attestationHash: ${result.attestationHash}`, ""].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  // Set rather than forced, so the SDK's sockets close before the loop ends.
  process.exitCode = 1;
});
