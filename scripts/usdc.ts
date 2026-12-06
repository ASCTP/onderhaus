/**
 * Circle's USDC on Stellar is a classic asset, so an account that will hold it needs a
 * trustline to the asset identified by code plus issuer. The code alone is not enough,
 * because any account can issue something called USDC.
 *
 * These issuers are verified rather than copied: deriving the Stellar Asset Contract address
 * from each asset and comparing it to the SDK's own contract constant reproduces
 * STELLAR_MAINNET.usdc and STELLAR_TESTNET.usdc exactly, so the classic asset named here is
 * provably the one the SDK moves.
 *
 * Kept out of src/ because the service never needs it. The service asks the SDK to check a
 * trustline; it never names the classic asset itself.
 */

import type { Network } from "../src/config.js";

export const USDC_CLASSIC_ISSUER: Record<Network, string> = {
  mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};
