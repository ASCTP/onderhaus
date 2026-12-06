/**
 * Source chains the relayer can settle burns from. Stellar stays the settlement hub, so the
 * contract never learns about this list. It only reads the source domain from the CCTP
 * message. The registry decides which domains a relayer is willing to serve and carries what
 * the relayer needs to read a burn on that chain.
 */
export interface SourceChain {
  /** CCTP domain id as it appears in the message header. */
  readonly domain: number;
  readonly name: string;
  readonly family: "evm";
  /** Decimals of the USDC that CCTP burns on this chain. */
  readonly usdcDecimals: number;
}

export const SOURCE_CHAINS: readonly SourceChain[] = [
  { domain: 6, name: "Base", family: "evm", usdcDecimals: 6 },
  { domain: 26, name: "Arc", family: "evm", usdcDecimals: 6 },
];

export const DEFAULT_SOURCE_DOMAINS: readonly number[] = [26];

export function findSourceChain(domain: number): SourceChain | undefined {
  return SOURCE_CHAINS.find((chain) => chain.domain === domain);
}

export function sourceChainName(domain: number): string {
  return findSourceChain(domain)?.name ?? `Domain ${domain}`;
}

/** Resolves a list of CCTP domains against the registry, rejecting unknown or repeated ones. */
export function resolveSourceChains(domains: readonly number[]): SourceChain[] {
  if (domains.length === 0) {
    throw new Error("At least one source domain is required.");
  }
  const seen = new Set<number>();
  return domains.map((domain) => {
    if (seen.has(domain)) throw new Error(`Source domain ${domain} is listed more than once.`);
    seen.add(domain);
    const chain = findSourceChain(domain);
    if (!chain) {
      const known = SOURCE_CHAINS.map((c) => `${c.domain} (${c.name})`).join(", ");
      throw new Error(`Source domain ${domain} is not in the registry. Known domains: ${known}.`);
    }
    return chain;
  });
}
