/**
 * Stage 3 (Slice 3B.1 — H20): True fail-fast parallel orchestration helper.
 *
 * Unlike raw `Promise.allSettled` (which waits for every slow sibling before inspecting failures)
 * or raw `Promise.all` (which ignores Supabase's `{ data, error }` resolved error objects and leaves
 * sibling promises unobserved), `runFailFastParallel`:
 *   1. Links a child `AbortController` to `parentSignal`.
 *   2. Normalizes each task's result via an optional `isFatal` predicate (catching Supabase `{ error }`).
 *   3. Aborts the shared child controller IMMEDIATELY on the first fatal failure or rejection.
 *   4. Always observes every sibling promise for cleanup so zero unhandled rejections escape.
 */

export interface FailFastTask<T> {
  readonly run: (signal: AbortSignal) => Promise<T>;
  readonly fatal?: boolean;
  readonly isFatalResult?: (value: T) => boolean;
}

export type FailFastOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

export async function runFailFastParallel<
  TTasks extends Record<string, FailFastTask<unknown>>,
>(
  tasks: TTasks,
  parentSignal?: AbortSignal,
): Promise<{
  readonly abortedFatal: boolean;
  readonly fatalKey: keyof TTasks | null;
  readonly fatalError: unknown;
  readonly results: {
    [K in keyof TTasks]: FailFastOutcome<
      TTasks[K] extends FailFastTask<infer R> ? R : never
    >;
  };
}> {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new Error('parent_aborted'));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason ?? new Error('parent_aborted'));
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let abortedFatal = false;
  let fatalKey: keyof TTasks | null = null;
  let fatalError: unknown = null;

  const keys = Object.keys(tasks) as Array<keyof TTasks>;
  const results = {} as Record<keyof TTasks, FailFastOutcome<unknown>>;

  const triggerFatal = (key: keyof TTasks, err: unknown) => {
    if (!abortedFatal) {
      abortedFatal = true;
      fatalKey = key;
      fatalError = err;
      controller.abort(err);
    }
  };

  let resolveEarly!: () => void;
  const earlyFatalPromise = new Promise<void>((resolve) => {
    resolveEarly = resolve;
  });

  const wrappedPromises = keys.map(async (key) => {
    const task = tasks[key];
    try {
      const value = await task.run(controller.signal);
      if (task.fatal !== false && task.isFatalResult && task.isFatalResult(value)) {
        results[key] = { ok: false, error: value };
        triggerFatal(key, value);
        resolveEarly();
        return;
      }
      results[key] = { ok: true, value };
    } catch (err) {
      results[key] = { ok: false, error: err };
      if (task.fatal !== false) {
        triggerFatal(key, err);
        resolveEarly();
      }
    }
  });

  const allDone = Promise.all(wrappedPromises).then(() => undefined);

  try {
    await Promise.race([allDone, earlyFatalPromise]);
    if (abortedFatal) {
      // Wait briefly for aborted siblings to unwind cleanly, and always attach a catch handler so
      // no lingering sibling can ever produce an unhandled rejection.
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
      void allDone.catch(() => undefined);
    }
  } finally {
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  for (const key of keys) {
    if (!(key in results)) {
      results[key] = { ok: false, error: fatalError ?? new Error('aborted_by_sibling_failure') };
    }
  }

  return {
    abortedFatal,
    fatalKey,
    fatalError,
    results: results as {
      [K in keyof TTasks]: FailFastOutcome<
        TTasks[K] extends FailFastTask<infer R> ? R : never
      >;
    },
  };
}
