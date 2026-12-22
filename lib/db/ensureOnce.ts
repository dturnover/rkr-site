/** Runs a table/index setup at most once per server instance.
 *
 * Concurrent callers share the one run. A failure is not remembered, so the
 * next request tries again instead of the instance staying broken until it is
 * recycled. */
export function ensureOnce(setup: () => Promise<void>): () => Promise<void> {
  let ensured: Promise<void> | null = null;
  return () =>
    (ensured ??= setup().catch((err) => {
      ensured = null;
      throw err;
    }));
}
