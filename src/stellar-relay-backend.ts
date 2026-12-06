import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET, checkStellarRecipientReady } from "@asctp/parabola";
import { fetchXlmBalanceStroops } from "./stellar.js";
import { RelayerError } from "./relayer.js";
import { withReadRetries } from "./retry.js";
import type {
  RelayBackend,
  RelaySubmission,
  SettlementContractConfig,
  SettlementReceipt,
} from "./relay-service.js";

const BASE_FEE = "1000000";
const CONFIG_TIMEOUT_SECONDS = 30;
const SUBMIT_TIMEOUT_SECONDS = 180;
const CONFIRM_TIMEOUT_MS = 120_000;
const CONFIRM_POLL_MS = 2_000;

export interface StellarRelayBackendOptions {
  readonly contractId: string;
  readonly keypair: Keypair;
  readonly rpcUrl?: string;
  readonly server?: rpc.Server;
}

/**
 * The Soroban adapter for the relay service. It owns the transaction build, simulation,
 * signing, submission, and receipt decoding, and exposes only the four operations the
 * service needs.
 */
export class StellarRelayBackend implements RelayBackend {
  readonly contractId: string;
  readonly relayer: string;
  private readonly keypair: Keypair;
  private readonly server: rpc.Server;

  constructor(options: StellarRelayBackendOptions) {
    this.contractId = options.contractId;
    this.keypair = options.keypair;
    this.relayer = options.keypair.publicKey();
    this.server = options.server ?? new rpc.Server(options.rpcUrl ?? STELLAR_TESTNET.sorobanRpcUrl);
  }

  /**
   * Reads the account sequence before anything is built or signed. The RPC occasionally
   * answers with no entry for an account that exists, so this retries. No transaction has
   * been submitted at this point, so a repeat cannot duplicate anything.
   */
  private loadAccount() {
    return withReadRetries(() => this.server.getAccount(this.relayer), 3, 400);
  }

  async readConfig(): Promise<SettlementContractConfig> {
    const account = await this.loadAccount();
    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(this.contractId).call("get_config"))
      .setTimeout(CONFIG_TIMEOUT_SECONDS)
      .build();
    const simulation = await this.server.simulateTransaction(transaction);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new RelayerError(`Could not read the settlement configuration: ${JSON.stringify(simulation)}`);
    }
    return scValToNative(simulation.result.retval) as SettlementContractConfig;
  }

  async checkReady(): Promise<{ exists: boolean; hasTrustline: boolean }> {
    const readiness = await checkStellarRecipientReady(this.relayer, "testnet");
    return { exists: readiness.exists, hasTrustline: readiness.hasTrustline };
  }

  readBalanceStroops(): Promise<bigint> {
    return fetchXlmBalanceStroops(this.relayer, "testnet");
  }

  async submit(messageHex: string, attestationHex: string): Promise<RelaySubmission> {
    const operation = new Contract(this.contractId).call(
      "settle",
      Address.fromString(this.relayer).toScVal(),
      nativeToScVal(Buffer.from(messageHex.slice(2), "hex"), { type: "bytes" }),
      nativeToScVal(Buffer.from(attestationHex.slice(2), "hex"), { type: "bytes" }),
    );
    const result = await this.signedSubmit(operation);
    if (!result.response.returnValue) {
      throw new RelayerError(`Settlement ${result.hash} did not return a receipt`);
    }

    const receipt = scValToNative(result.response.returnValue) as SettlementReceipt;
    return {
      txHash: result.hash,
      receipt,
      ledger: result.response.ledger,
      ledgerClosedAt:
        result.response.createdAt > 0
          ? new Date(result.response.createdAt * 1000).toISOString()
          : new Date().toISOString(),
      feeChargedStroops: feeCharged(result.response),
    };
  }

  private get networkPassphrase(): string {
    return STELLAR_TESTNET.networkPassphrase;
  }

  private async signedSubmit(
    operation: xdr.Operation,
  ): Promise<{ hash: string; response: rpc.Api.GetSuccessfulTransactionResponse }> {
    const account = await this.loadAccount();
    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(SUBMIT_TIMEOUT_SECONDS)
      .build();
    const prepared = await this.server.prepareTransaction(transaction);
    prepared.sign(this.keypair);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status !== "PENDING") {
      throw new RelayerError(`Stellar submission failed: ${JSON.stringify(sent)}`);
    }

    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const response = await this.server.getTransaction(sent.hash);
      if (response.status === "SUCCESS") return { hash: sent.hash, response };
      if (response.status === "FAILED") {
        throw new RelayerError(`Stellar transaction ${sent.hash} failed`);
      }
      await new Promise((resolve) => setTimeout(resolve, CONFIRM_POLL_MS));
    }
    throw new RelayerError(`Timed out waiting for Stellar transaction ${sent.hash}`);
  }
}

function feeCharged(response: rpc.Api.GetSuccessfulTransactionResponse): bigint | undefined {
  try {
    return BigInt(response.resultXdr.feeCharged().toString());
  } catch {
    return undefined;
  }
}
