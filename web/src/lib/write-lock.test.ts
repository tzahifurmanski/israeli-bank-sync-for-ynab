// @vitest-environment node
/**
 * Pins the write lock's FIFO promise-chain contract, and that a lock is shared by
 * name across copies of the module. `payee-aliases-store.ts` and
 * `sync-decisions-store.ts` serialize writes to their single-document files with it.
 *
 * Every FIFO test here is written to go RED against a no-op pass-through lock
 * (`(fn) => fn()`), not just against "no lock at all" in the abstract: a pass-through
 * produces byte-identical `completed` ordering to the real lock when no callback awaits before
 * finishing, so ordering alone is not a safe assertion. `active`/`maxActive` and the "not yet
 * recorded" check below are what actually distinguish serialized execution from none.
 */
import { describe, it, expect, vi } from 'vitest';
import { sharedWriteLock, type WriteLock } from './write-lock';

/** A lock nobody else holds: a name no other test uses. */
let lockCount = 0;
const freshLock = (): WriteLock => sharedWriteLock(`write-lock-test-${lockCount++}`);

/** A promise plus its resolve/reject, so a test can decide exactly when it settles. */
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('a write lock', () => {
  it('never runs two callbacks concurrently, and completes them in FIFO order', async () => {
    const lock = freshLock();
    let active = 0;
    let maxActive = 0;
    const completed: string[] = [];

    const run = (label: string) =>
      lock(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        completed.push(label);
      });

    await Promise.all([run('r1'), run('r2'), run('r3')]);

    // A pass-through lock lets all three callbacks start before any of them yields, so
    // `active` would reach 3 — the real lock never lets it exceed 1.
    expect(maxActive).toBe(1);
    expect(completed).toEqual(['r1', 'r2', 'r3']);
  });

  it('passes the callback return value through to the caller', async () => {
    const lock = freshLock();

    await expect(lock(async () => 42)).resolves.toBe(42);
  });

  it('a rejecting callback releases the lock for the next caller, and the rejection reaches only the caller that threw', async () => {
    const lock = freshLock();
    const d = deferred();
    const events: string[] = [];

    const p1 = lock(async () => {
      await d.promise;
      throw new Error('boom');
    });
    const p2 = lock(async () => {
      events.push('start2');
      return 'ok2';
    });

    // p1 is still parked on the deferred — a pass-through lock would already have run p2's
    // callback synchronously right here (nothing serializes it behind p1); the real lock keeps
    // p2 queued until p1's callback finishes, however it finishes.
    expect(events).toEqual([]);

    d.resolve();

    await expect(p1).rejects.toThrow('boom');
    expect(events).toEqual(['start2']);
    await expect(p2).resolves.toBe('ok2');
  });
});

describe('sharedWriteLock', () => {
  it('gives every copy of this module the SAME lock for a name', async () => {
    // `next dev` compiles each route into its own module graph, so a lock created at module
    // level is one lock PER ROUTE: the import route and the close route would never queue behind
    // each other. Two copies of the module stand in for two routes.
    vi.resetModules();
    const first = await import('./write-lock');
    vi.resetModules();
    const second = await import('./write-lock');
    expect(first.sharedWriteLock).not.toBe(second.sharedWriteLock); // really two copies

    const lockA = first.sharedWriteLock('test-same-name');
    const lockB = second.sharedWriteLock('test-same-name');
    let active = 0;
    let maxActive = 0;
    const run = (lock: WriteLock) =>
      lock(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        await Promise.resolve();
        active--;
      });

    await Promise.all([run(lockA), run(lockB), run(lockA), run(lockB)]);

    expect(maxActive).toBe(1);
  });

  it('keeps different names independent', async () => {
    const d = deferred();
    const events: string[] = [];

    const held = sharedWriteLock('test-name-a')(async () => {
      await d.promise;
    });
    await sharedWriteLock('test-name-b')(async () => {
      events.push('b ran');
    });

    // `b` ran while `a` was still held: it was not queued behind it.
    expect(events).toEqual(['b ran']);
    d.resolve();
    await held;
  });
});
