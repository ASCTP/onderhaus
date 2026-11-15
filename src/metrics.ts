/**
 * Prometheus text exposition for the relay endpoint. The counters are process-local, which
 * is the normal Prometheus model: a restart resets them and the scrape target sees a reset
 * alongside the process start, not a gap in the underlying truth.
 *
 * Token amounts are exposed in micro USDC. Stellar USDC is issued at 7 decimals, so one
 * unit is divided by ten before it becomes a metric. The smallest unit is below the
 * resolution any relayer decision uses, and integer metrics avoid float drift.
 */

export class RelayMetrics {
  private readonly enabled: boolean;
  private readonly requests = new Map<string, number>();
  private settlementCount = 0;
  private volumeUnits = 0n;
  private feeUnits = 0n;
  private payoutUnits = 0n;
  private treasuryUnits = 0n;
  private lastSettlementAt: number | null = null;
  private inFlight = 0;

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  begin(): void {
    this.inFlight += 1;
  }

  end(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  recordRequest(outcome: string): void {
    this.requests.set(outcome, (this.requests.get(outcome) ?? 0) + 1);
  }

  recordSettlement(fees: {
    readonly amount: bigint;
    readonly fee: bigint;
    readonly relayerFee: bigint;
    readonly treasuryFee: bigint;
  }): void {
    this.settlementCount += 1;
    this.volumeUnits += fees.amount;
    this.feeUnits += fees.fee;
    this.payoutUnits += fees.relayerFee;
    this.treasuryUnits += fees.treasuryFee;
    this.lastSettlementAt = Date.now() / 1000;
  }

  render(): string {
    const lines: string[] = [];

    gauge(lines, "onderhaus_relay_enabled", "Whether the relay endpoint is configured.", this.enabled ? 1 : 0);
    gauge(lines, "onderhaus_relay_in_flight", "Relay requests currently being processed.", this.inFlight);
    gauge(
      lines,
      "onderhaus_relay_last_settlement_timestamp_seconds",
      "Unix timestamp of the last successful settlement.",
      this.lastSettlementAt ?? 0,
    );

    lines.push("# HELP onderhaus_relay_requests_total Relay requests by outcome.");
    lines.push("# TYPE onderhaus_relay_requests_total counter");
    for (const [outcome, count] of [...this.requests.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`onderhaus_relay_requests_total{outcome="${escapeLabel(outcome)}"} ${count}`);
    }

    counter(lines, "onderhaus_relay_settlements_total", "Successful settlements submitted by this process.", this.settlementCount);
    counter(lines, "onderhaus_relay_volume_usdc_micro_total", "Settled USDC volume in micro units.", micro(this.volumeUnits));
    counter(lines, "onderhaus_relay_fees_usdc_micro_total", "Settlement fees collected in micro USDC.", micro(this.feeUnits));
    counter(lines, "onderhaus_relay_payout_usdc_micro_total", "USDC paid to relayers in micro units.", micro(this.payoutUnits));
    counter(
      lines,
      "onderhaus_relay_treasury_usdc_micro_total",
      "USDC paid to the treasury in micro units.",
      micro(this.treasuryUnits),
    );

    return `${lines.join("\n")}\n`;
  }
}

function micro(units: bigint): string {
  return (units / 10n).toString();
}

function gauge(lines: string[], name: string, help: string, value: number): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} gauge`);
  lines.push(`${name} ${value}`);
}

function counter(lines: string[], name: string, help: string, value: number | string): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} counter`);
  lines.push(`${name} ${value}`);
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}
