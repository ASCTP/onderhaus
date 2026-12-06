/** Display names for CCTP source domains. Unknown domains fall back to the raw id. */
export const SOURCE_CHAIN_NAMES: Readonly<Record<number, string>> = {
  6: "Base",
  26: "Arc",
};

export function sourceChainName(domain: number): string {
  return SOURCE_CHAIN_NAMES[domain] ?? `Domain ${domain}`;
}
