/**
 * Produces the burn that the paymaster completes, by calling the SDK's transfer() with no
 * destinationSigner. That omission is the whole point: the SDK burns on the source chain and
 * stops, returning status "pending" with the burnTxHash the service needs. With a
 * destinationSigner the SDK would finish the transfer itself and there would be nothing left
 * for the service to do.
 *
 * This is the input side of the run, and it spends real USDC on the source chain. It is
 * deliberately separate from the service: the service never burns, it only completes, so a
 * harness that produced the burn inside the service would not be exercising the real
 * boundary.
 *
 * Recoverability, which is the property that matters most here. A burn that lands is a
 * Circle-attested CCTP message and cannot be destroyed; anyone holding its hash can complete
 * it later. The failure this script must therefore never commit is losing the hash, so every
 * post-burn error path prints it and hands over the completion command. Nothing is retried
 * automatically, because an automatic resubmit after an ambiguous burn is how the same USDC
 * gets burned twice.
 *
 * Usage:
 *   pnpm exec tsx scripts/burn.ts --from arc --to stellar --amount 1 --yes
 *   pnpm exec tsx scripts/burn.ts --from stellar --to arc --amount 1 --yes
 *
 * On mainnet --yes is required, and on its own it only confirms intent: the SDK still
 * refuses to burn to a Stellar recipient that does not exist or holds no USDC trustline.
 */

import { TransferError, transfer } from "@asctp/parabola";
import type { ChainId, TransferResult, TransferSpeed } from "@asctp/parabola";
import { Keypair } from "@stellar/stellar-sdk";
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

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is not set. Load an env file with --env-file, or export it.`);
  }
  return value;
}

/**
 * The one failure that is not a clean no-op. The burn transaction was broadcast, so whether
 * it landed is unknown, and the hash is the only handle on it. Printed last and alone so it
 * is the thing left on screen.
 */
function reportUncertainBurn(err: TransferError, from: string, to: string): void {
  process.stderr.write(
    [
      "",
      "The burn did not return a result, and it may or may not have landed.",
      "",
      `  burnTxHash:  ${err.burnTxHash}`,
      err.attestationHash ? `  attestation: ${err.attestationHash}` : "  attestation: none yet",
      "",
      "Check that hash on the source chain's explorer before doing anything else.",
      "  If it succeeded: the USDC is gone from the source chain and is recoverable. Do NOT",
      "  burn again. Complete it instead:",
      `    pnpm exec tsx scripts/recover.ts --from ${from} --to ${to} --burn ${err.burnTxHash} --dest-key-env <VAR>`,
      "  If it failed or is absent: nothing moved. Running this script again is safe.",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.mainnet";
  const loaded = applyEnvFile(envFile);
  if (!loaded) {
    throw new Error(`Could not read ${envFile}. Generate it with scripts/generate-accounts.ts.`);
  }

  const network = (readFlag("network") ?? process.env.NETWORK?.trim() ?? "mainnet") as Network;
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error(`network must be mainnet or testnet, got ${network}`);
  }

  const from = readFlag("from") as ChainId | undefined;
  const to = readFlag("to") as ChainId | undefined;
  if (!from || !to) {
    throw new Error("Provide --from and --to, each arc or stellar.");
  }
  const amount = readFlag("amount") ?? "1";
  const speed = (readFlag("speed") ?? "standard") as TransferSpeed;

  // The signer is native to the source chain, because the burn is what it pays for.
  let signer;
  let defaultRecipient;
  if (from === "arc") {
    signer = buildArcServiceSigner(requiredEnv("ARC_BURNER_PRIVATE_KEY"), network, arcRpcUrlFor(network, process.env.ARC_RPC_URL)).signer;
    defaultRecipient = Keypair.fromSecret(requiredEnv("STELLAR_RECIPIENT_SECRET_KEY")).publicKey();
  } else {
    signer = buildServiceSigner(requiredEnv("STELLAR_BURNER_SECRET_KEY")).signer;
    defaultRecipient = requiredEnv("ARC_RECIPIENT_ADDRESS");
  }
  const recipient = readFlag("recipient") ?? defaultRecipient;

  // A burn is irreversible and spends real USDC, so mainnet requires the run to be asked for
  // explicitly. This is not a substitute for the recipient pre-check the SDK does later; it
  // guards the case where the script runs by accident, with the wrong amount, or from a
  // stray shell history line.
  if (network === "mainnet" && !process.argv.includes("--yes")) {
    process.stdout.write(
      [
        "",
        "This would burn real USDC on mainnet:",
        "",
        `  from:       ${from}`,
        `  to:         ${to}`,
        `  amount:     ${amount} USDC`,
        `  recipient:  ${recipient}`,
        `  speed:      ${speed}`,
        "",
        "Re-run with --yes to proceed.",
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`\nBurning ${amount} USDC ${from} -> ${to} on ${network}, recipient ${recipient}\n`);

  let result: TransferResult;
  try {
    result = await transfer({
      from,
      to,
      amount,
      recipient,
      speed,
      signer,
      network,
      // No destinationSigner on purpose. The mint is left for the paymaster.
      options: { stellarRpcUrl: process.env.STELLAR_RPC_URL?.trim() || undefined },
    });
  } catch (err) {
    if (err instanceof TransferError) {
      reportUncertainBurn(err, from, to);
    }
    throw err;
  }

  process.stdout.write(
    [
      "",
      `status:          ${result.status}`,
      `burnTxHash:      ${result.burnTxHash}`,
      `attestationHash: ${result.attestationHash || "(none yet)"}`,
      `mintTxHash:      ${result.mintTxHash || "(left pending for the service)"}`,
      `fee:             ${result.fee}`,
      `durationMs:      ${result.durationMs}`,
      "",
      "Send burnTxHash and the same recipient to POST /v1/complete.",
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  // A TransferError was already reported with its hash; anything else is a clean failure
  // where no burn landed, so the message alone is the whole story. The exit code is set
  // rather than forced, so the SDK's sockets close before the loop ends instead of being
  // torn down mid-close, which is noisy on Windows.
  if (!(err instanceof TransferError)) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`\n${message}\n`);
  }
  process.exitCode = 1;
});
