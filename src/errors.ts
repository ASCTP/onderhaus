/**
 * Errors the service raises on its own behalf, each carrying the HTTP status and a stable
 * machine-readable code. Route handlers map these to responses; anything that is not a
 * PaymasterError is treated as an unexpected failure and reported as 500 without leaking
 * its message to the caller.
 */

export class PaymasterError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly txHash?: string;

  constructor(message: string, status: number, code: string, retryable = false, txHash?: string) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    if (txHash !== undefined) this.txHash = txHash;
  }
}

export class ValidationError extends PaymasterError {
  constructor(message: string) {
    super(message, 400, "validation_error");
  }
}

export class UnauthorizedError extends PaymasterError {
  constructor(message: string) {
    super(message, 401, "unauthorized");
  }
}

export class NetworkMismatchError extends PaymasterError {
  constructor(message: string) {
    super(message, 400, "network_mismatch");
  }
}

export class RecipientNotReadyError extends PaymasterError {
  constructor(message: string) {
    super(message, 422, "recipient_not_ready");
  }
}

/**
 * The burn is real but Circle has not attested it yet. This is a normal, expected state
 * shortly after a burn, not a failure, so it is surfaced as retryable rather than as an
 * error the caller should stop on.
 */
export class AttestationPendingError extends PaymasterError {
  constructor(message: string) {
    super(message, 409, "attestation_pending", true);
  }
}

export class RateLimitedError extends PaymasterError {
  constructor(message: string) {
    super(message, 429, "rate_limited", true);
  }
}

/**
 * Another request for the same burn is already being submitted. Distinct from
 * AttestationPendingError because the caller is not waiting on Circle here, it is waiting
 * on this service's own in-flight submission.
 */
export class MintInProgressError extends PaymasterError {
  constructor(message: string) {
    super(message, 409, "mint_in_progress", true);
  }
}

export class SpendCapExceededError extends PaymasterError {
  constructor(message: string) {
    super(message, 429, "spend_cap_exceeded");
  }
}

export class BalanceHaltError extends PaymasterError {
  constructor(message: string) {
    super(message, 503, "insufficient_service_balance", true);
  }
}

/**
 * A direction this service knows how to complete, on a deployment that was not given the
 * account which pays for it. Deliberately not a validation error, since the request was
 * well formed and the caller did nothing wrong: the same request would be served by a
 * deployment holding a second funded key.
 */
export class DirectionUnavailableError extends PaymasterError {
  constructor(message: string) {
    super(message, 501, "direction_unavailable");
  }
}

export class UpstreamError extends PaymasterError {
  constructor(message: string, txHash?: string) {
    super(message, 502, "upstream_error", true, txHash);
  }
}

/**
 * The relay endpoint is not configured on this deployment. The request is well formed, but
 * no relayer key or settlement contract was supplied, so there is nothing to submit with.
 */
export class RelayUnavailableError extends PaymasterError {
  constructor(message = "The relay endpoint is not configured on this deployment.") {
    super(message, 501, "relay_unavailable");
  }
}

/**
 * The burn exists but does not target this settlement deployment. A caller can correct the
 * input, so this is a validation outcome rather than an upstream failure.
 */
export class RelayRejectedError extends PaymasterError {
  constructor(message: string) {
    super(message, 422, "settlement_rejected");
  }
}

/**
 * Settling is valid but unprofitable for this relayer. The on-chain fee is fixed per
 * deployment, so retrying the same burn cannot change the outcome.
 */
export class PayoutBelowFloorError extends PaymasterError {
  constructor(message: string) {
    super(message, 402, "payout_below_floor");
  }
}

/**
 * Another request for the same burn is already being submitted by this process. The caller
 * is waiting on this service rather than on Circle, so retrying is reasonable.
 */
export class SettlementInProgressError extends PaymasterError {
  constructor(message: string) {
    super(message, 409, "settlement_in_progress", true);
  }
}

/**
 * The indexed settlement already exists for this message. Settling again would revert on
 * chain, so the caller is pointed at the existing record instead.
 */
export class SettlementAlreadyIndexedError extends PaymasterError {
  constructor(message: string) {
    super(message, 409, "settlement_already_indexed");
  }
}

/**
 * The relayer account is missing, has no USDC trustline, cannot be read, or is below its
 * XLM floor. This is an operator problem, not a caller problem, but it is retryable once
 * the account is funded or the RPC recovers.
 */
export class RelayerNotReadyError extends PaymasterError {
  constructor(message: string) {
    super(message, 503, "relayer_not_ready", true);
  }
}
