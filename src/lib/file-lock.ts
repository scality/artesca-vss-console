// Cross-process file lock for the data volume.
//
// Two pods write the config store (src/lib/config-store/file.ts). The console
// pod serves the UI (camera upserts, prompt-set edits, scenario writes) and the `reconcile-agent` pod writes a
// `reconcileStatus` on every tick plus a one-shot prompt-set seed at boot — and
// the console additionally fires one startup convergence pass of its own, so
// even a deployment with `RECONCILE_LOOP_DISABLED` has two writers rather than
// one. Every write here is a read-modify-write of one file, so without a lock
// the agent's status write and an operator's camera edit are a lost update, and
// the loser is whichever finished first.
//
// An in-process mutex would not reach across pods. The lock is therefore a file
// beside the data, created with O_CREAT|O_EXCL — atomic on the shared volume
// both pods mount.
//
// The Start-VSS request record (src/lib/vss-request.ts) holds the same kind of
// lock on its own file.

import "server-only";
import { promises as fs } from "fs";
import { hostname } from "os";
import path from "path";

export class FileLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileLockTimeoutError";
  }
}

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 50;

/** Per-path in-process queue, so same-process writers wait on a promise instead
 *  of spinning on the lock file. The cross-process lock is still what makes the
 *  write safe; this only keeps the common case off the retry path. */
const queues = new Map<string, Promise<unknown>>();

async function acquire(lockPath: string): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fh = await fs.open(lockPath, "wx");
      await fh.writeFile(`${process.pid}@${hostname()} ${new Date().toISOString()}\n`);
      await fh.close();
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // A pod killed mid-write leaves the file behind. Reclaim it by age rather
      // than by pid: the holder is in another container and its pids mean
      // nothing here.
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue; // vanished between EEXIST and stat — try to take it
      }
      if (Date.now() > deadline) {
        throw new FileLockTimeoutError(
          `timed out after ${LOCK_TIMEOUT_MS}ms waiting for ${lockPath}; another writer is holding it`,
        );
      }
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }
}

/** Run `fn` holding `<file>.lock`. Same-process callers queue on a promise;
 *  other processes wait on the lock file (stale after 30 s, give up after 10 s). */
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`;
  const run = async (): Promise<T> => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await acquire(lockPath);
    try {
      return await fn();
    } finally {
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  };
  // Chain onto whatever this process already has queued for the same file. The
  // stored promise is the swallowed one: a failed write must not reject the next
  // writer's turn, only its own caller.
  const prior = queues.get(file) ?? Promise.resolve();
  const result = prior.then(run, run);
  const turn = result.then(
    () => {},
    () => {},
  );
  queues.set(file, turn);
  // Drop the entry once this is the last turn, so a long-lived process holding
  // many instances does not accumulate one settled promise per file forever.
  void turn.then(() => {
    if (queues.get(file) === turn) queues.delete(file);
  });
  return result;
}
