/**
 * Retries a read-only call after a transient failure, such as a dropped connection or an RPC
 * node that briefly does not know an account. The delay grows linearly with each attempt.
 *
 * Only reads belong here. A submission must never be retried, because a repeat after an
 * ambiguous failure could spend fees on a settlement that already landed.
 */
export async function withReadRetries<T>(
  read: () => Promise<T>,
  retries: number,
  delayMs: number,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (err) {
      if (attempt >= retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
}
