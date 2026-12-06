import { Keypair } from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "@asctp/parabola";
import { formatFixed, parseFixed } from "../src/amounts.js";
import { applyEnvFile } from "../src/env-file.js";
import { RelayerError } from "../src/relayer.js";
import { SettlementRelayer } from "../src/relay-service.js";
import { resolveSourceChains } from "../src/source-chains.js";
import { StellarRelayBackend } from "../src/stellar-relay-backend.js";

const USDC_DECIMALS = 7;
const DEFAULT_MIN_PAYOUT = "0.005";

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new RelayerError(`--${name} requires a value`);
  }
  return value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new RelayerError(`${name} is not set in the loaded env file`);
  return value;
}

async function main(): Promise<void> {
  const envFile = readFlag("env-file") ?? ".env.testnet";
  if (!applyEnvFile(envFile)) throw new RelayerError(`Could not read ${envFile}`);

  const network = process.env.NETWORK?.trim() ?? "testnet";
  if (network !== "testnet") throw new RelayerError(`The relayer runs on testnet only, got ${network}`);

  const contractId = readFlag("contract");
  const burnTxHash = readFlag("burn");
  if (!contractId) throw new RelayerError("--contract is required");
  if (!burnTxHash) throw new RelayerError("--burn is required");

  const sourceDomain = Number(readFlag("source-domain") ?? "26");
  if (!Number.isInteger(sourceDomain) || sourceDomain < 0) {
    throw new RelayerError("--source-domain must be a CCTP domain id");
  }

  const keyEnv = readFlag("relayer-key-env") ?? "STELLAR_BURNER_SECRET_KEY";
  const keypair = Keypair.fromSecret(requiredEnv(keyEnv));
  const minPayout = parseFixed(readFlag("min-payout") ?? DEFAULT_MIN_PAYOUT, USDC_DECIMALS, "Minimum payout");
  const rpcUrl = process.env.STELLAR_RPC_URL?.trim() || STELLAR_TESTNET.sorobanRpcUrl;

  const backend = new StellarRelayBackend({ contractId, keypair, rpcUrl });
  const relayer = new SettlementRelayer({
    backend,
    sourceChains: resolveSourceChains([sourceDomain]),
    minPayoutUnits: minPayout,
    xlmFloorStroops: 0n,
  });

  const quote = await relayer.quote(burnTxHash, sourceDomain);
  process.stdout.write(
    [
      "",
      `Contract:       ${quote.contractId}`,
      `Burn:           ${quote.burnTxHash}`,
      `Message:        ${quote.sourceDomain}:${quote.nonce}`,
      `Recipient:      ${quote.recipient}`,
      `Fee:            ${formatFixed(quote.fee, USDC_DECIMALS)} USDC`,
      `Relayer share:  ${formatFixed(quote.relayerFee, USDC_DECIMALS)} USDC`,
      `Treasury share: ${formatFixed(quote.treasuryFee, USDC_DECIMALS)} USDC`,
      `Minimum payout: ${formatFixed(quote.minPayoutUnits, USDC_DECIMALS)} USDC`,
      `Relayer XLM:    ${formatFixed(quote.xlmBalanceStroops, USDC_DECIMALS)} XLM`,
      "",
    ].join("\n"),
  );

  const result = await relayer.settle(quote);
  process.stdout.write(
    [
      `Settle tx:      ${result.txHash}`,
      `Message:        ${result.receipt.source_domain}:${Buffer.from(result.receipt.nonce).toString("hex")}`,
      `Forwarded to:   ${result.receipt.recipient}`,
      `Minted:         ${formatFixed(result.receipt.amount, USDC_DECIMALS)} USDC`,
      `Relayer paid:   ${formatFixed(result.receipt.relayer_fee, USDC_DECIMALS)} USDC`,
      `Treasury paid:  ${formatFixed(result.receipt.treasury_fee, USDC_DECIMALS)} USDC`,
      "",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n${message}\n`);
  process.exitCode = 1;
});
