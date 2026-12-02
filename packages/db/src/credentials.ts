import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Worker } from 'node:worker_threads';

// Native password hashing is loaded only when a password operation is invoked.
// Importing custody-adjacent code never initializes argon2 or generates material.
async function passwordHasher() { return import('@node-rs/argon2'); }

export class Argon2OverloadedError extends Error {
  readonly code = 'ARGON2_OVERLOADED';
  constructor(message = 'Authentication capacity saturated; retry shortly') {
    super(message);
    this.name = 'Argon2OverloadedError';
  }
}

interface Argon2WorkerTask {
  readonly id: number;
  readonly op: 'hash' | 'verify';
  readonly arg1: string;
  readonly arg2?: string;
  readonly resolve: (value: string | boolean) => void;
  readonly reject: (reason: unknown) => void;
}

const ARGON2_WORKER_SCRIPT = `
  (async () => {
    const { parentPort, workerData } = await import('node:worker_threads');
    const argon2 = await import(workerData.argon2Url);
    if (!parentPort) return;
    parentPort.on('message', async (msg) => {
      try {
        const result = msg.op === 'hash'
          ? await argon2.hash(msg.arg1, msg.options)
          : await argon2.verify(msg.arg1, msg.arg2);
        parentPort.postMessage({ id: msg.id, ok: true, result });
      } catch (err) {
        parentPort.postMessage({
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });
  })().catch((err) => {
    setImmediate(() => { throw err; });
  });
`;

/**
 * Credential primitives shared by passwords, session tokens, and API keys.
 *
 * Two different hashing strategies live here on purpose, and conflating them is
 * the classic mistake in both directions:
 *
 *   * Passwords are low-entropy and human-chosen, so they need a *slow*,
 *     memory-hard hash (argon2id) to make offline cracking expensive.
 *   * Session tokens and API keys are 256 bits of CSPRNG output. There is no
 *     guessing attack to slow down, so a slow hash would buy nothing and would
 *     put ~110 ms on the critical path of *every authenticated request*.
 *     SHA-256 with a constant-time compare is the correct choice.
 */

/**
 * OWASP-recommended argon2id configuration. Measured at ~110 ms on a 2-core box;
 * see `docs/plans/stage-1-design.md` for the benchmark and why the higher-memory
 * variant was rejected.
 *
 * Safe to change without a migration: an argon2 encoded hash embeds its own
 * parameters, so `verifyPassword` keeps working against hashes written under any
 * previous configuration.
 */
const ARGON2_OPTIONS = {
  memoryCost: 47104,
  timeCost: 1,
  parallelism: 1
} as const;

interface PoolWorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: Argon2WorkerTask | null;
}

let poolInitPromise: Promise<readonly PoolWorkerSlot[] | null> | null = null;
let poolSlots: PoolWorkerSlot[] = [];
const pendingTasks: Argon2WorkerTask[] = [];
let nextTaskId = 1;

function maxArgon2Workers(): number {
  const raw = Number(process.env.ARGON2_WORKERS ?? '');
  if (Number.isInteger(raw) && raw >= 1 && raw <= 16) return raw;
  return 4;
}

function maxArgon2Queue(): number {
  const raw = Number(process.env.ARGON2_MAX_QUEUE ?? '64');
  return Number.isInteger(raw) && raw >= 1 && raw <= 1024 ? raw : 64;
}

function pumpArgon2Queue(): void {
  while (pendingTasks.length > 0) {
    const idleSlot = poolSlots.find((s) => !s.busy);
    if (!idleSlot) return;
    const task = pendingTasks.shift()!;
    idleSlot.busy = true;
    idleSlot.currentTask = task;
    idleSlot.worker.ref();
    idleSlot.worker.postMessage({
      id: task.id,
      op: task.op,
      arg1: task.arg1,
      arg2: task.arg2,
      options: ARGON2_OPTIONS
    });
  }
}

async function ensureWorkerPool(): Promise<readonly PoolWorkerSlot[] | null> {
  if (process.env.ARGON2_DISABLE_WORKERS === 'true') return null;
  if (poolSlots.length > 0) return poolSlots;
  if (poolInitPromise) return poolInitPromise;

  poolInitPromise = (async () => {
    try {
      const [{ Worker: WorkerCtor }, os, { createRequire }, { pathToFileURL }] = await Promise.all([
        import('node:worker_threads'),
        import('node:os'),
        import('node:module'),
        import('node:url')
      ]);
      const localRequire = createRequire(import.meta.url);
      const argon2Url = pathToFileURL(localRequire.resolve('@node-rs/argon2')).href;
      const workerCount = process.env.ARGON2_WORKERS
        ? maxArgon2Workers()
        : Math.min(4, Math.max(2, os.availableParallelism()));
      const created: PoolWorkerSlot[] = [];
      for (let i = 0; i < workerCount; i += 1) {
        const w = new WorkerCtor(ARGON2_WORKER_SCRIPT, {
          eval: true,
          workerData: { argon2Url }
        });
        const slot: PoolWorkerSlot = { worker: w, busy: false, currentTask: null };
        w.on('message', (msg: { id: number; ok: boolean; result?: string | boolean; error?: string }) => {
          const task = slot.currentTask;
          slot.currentTask = null;
          slot.busy = false;
          if (task && task.id === msg.id) {
            if (msg.ok) task.resolve(msg.result as string | boolean);
            else task.reject(new Error(msg.error ?? 'Argon2 worker operation failed'));
          }
          pumpArgon2Queue();
          if (!slot.busy) slot.worker.unref();
        });
        w.on('error', (error) => {
          const task = slot.currentTask;
          slot.currentTask = null;
          slot.busy = false;
          if (task) task.reject(error);
          pumpArgon2Queue();
          if (!slot.busy) slot.worker.unref();
        });
        w.unref();
        created.push(slot);
      }
      poolSlots = created;
      return poolSlots;
    } catch {
      return null;
    }
  })();

  return poolInitPromise;
}

async function runArgon2Task(op: 'hash' | 'verify', arg1: string, arg2?: string): Promise<string | boolean> {
  const slots = await ensureWorkerPool();
  if (!slots || slots.length === 0) {
    const native = await passwordHasher();
    return op === 'hash'
      ? native.hash(arg1, ARGON2_OPTIONS)
      : native.verify(arg1, arg2 ?? '');
  }
  if (pendingTasks.length >= maxArgon2Queue()) {
    throw new Argon2OverloadedError();
  }
  return new Promise<string | boolean>((resolve, reject) => {
    pendingTasks.push({
      id: nextTaskId++,
      op,
      arg1,
      arg2,
      resolve,
      reject
    });
    pumpArgon2Queue();
  });
}

export function getArgon2PoolStats(): { readonly workers: number; readonly busy: number; readonly queued: number } {
  return {
    workers: poolSlots.length,
    busy: poolSlots.filter((s) => s.busy).length,
    queued: pendingTasks.length
  };
}

export async function shutdownArgon2Pool(): Promise<void> {
  const slots = poolSlots.splice(0);
  poolInitPromise = null;
  while (pendingTasks.length > 0) {
    pendingTasks.shift()!.reject(new Error('Argon2 pool shutting down'));
  }
  await Promise.all(slots.map((slot) => slot.worker.terminate().catch(() => undefined)));
}

/**
 * Verified against at login when the email is unknown, so that a request for a
 * nonexistent account costs the same time as one for a real account. Without
 * this, response latency is a user-enumeration oracle regardless of how careful
 * the response *bodies* are.
 *
 * Generated once at module load rather than hard-coded, so no real password can
 * ever collide with it.
 */
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= runArgon2Task('hash', randomBytes(32).toString('hex')) as Promise<string>;
  return dummyHashPromise;
}

export async function hashPassword(password: string): Promise<string> {
  return (await runArgon2Task('hash', password)) as string;
}

export async function verifyPassword(encoded: string, password: string): Promise<boolean> {
  try {
    return Boolean(await runArgon2Task('verify', encoded, password));
  } catch (error) {
    if (error instanceof Argon2OverloadedError) throw error;
    // A malformed or truncated stored hash must fail closed, not throw a 500
    // that tells the caller their password was at least well-formed.
    return false;
  }
}

/**
 * Burns the same time as a real verify for an account that does not exist.
 * Always returns false.
 */
export async function verifyPasswordAgainstDummy(password: string): Promise<boolean> {
  try {
    await runArgon2Task('verify', await dummyHash(), password);
  } catch (error) {
    if (error instanceof Argon2OverloadedError) throw error;
  }
  return false;
}

/** 256 bits of CSPRNG output, base64url so it is cookie- and header-safe. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/**
 * Constant-time comparison of two SHA-256 digests.
 *
 * `timingSafeEqual` throws on length mismatch, which would itself leak, so the
 * length is checked first and a mismatch simply returns false.
 */
export function tokenMatches(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ApiKeyParts {
  /** The full secret. Shown to the user once and never stored. */
  readonly key: string;
  /** Indexed lookup handle, safe to store and display. */
  readonly prefix: string;
  readonly hash: Buffer;
}

/** Length of the indexed lookup prefix, in characters. */
const API_KEY_PREFIX_LENGTH = 8;
const API_KEY_VENDOR = 'swat_';

/**
 * Format: `swat_<prefix>_<secret>`.
 *
 * The prefix is what makes verification one indexed equality instead of a scan
 * over every key row comparing hashes — that alternative degrades linearly with
 * key count and leaks timing.
 *
 * The prefix is **hex**, not base64url, specifically so it cannot contain `_` or
 * `-`. It appears in logs and support conversations, and a delimiter inside the
 * delimited field is how the first version of `parseApiKeyPrefix` broke.
 */
export function generateApiKey(): ApiKeyParts {
  const prefix = randomBytes(4).toString('hex').slice(0, API_KEY_PREFIX_LENGTH);
  const secret = randomBytes(32).toString('base64url');
  const key = `${API_KEY_VENDOR}${prefix}_${secret}`;
  return { key, prefix, hash: hashToken(key) };
}

/**
 * Extracts the lookup prefix from a presented key, or null if malformed.
 *
 * Parsed by position rather than by `split('_')`: the secret is base64url, whose
 * alphabet includes `_`, so splitting yields a variable number of parts and a
 * naive `parts.length !== 3` check rejects perfectly valid keys. The prefix is
 * fixed-width, so slicing is both correct and unambiguous.
 */
export function parseApiKeyPrefix(key: string): string | null {
  if (!key.startsWith(API_KEY_VENDOR)) return null;
  const prefix = key.slice(API_KEY_VENDOR.length, API_KEY_VENDOR.length + API_KEY_PREFIX_LENGTH);
  if (prefix.length !== API_KEY_PREFIX_LENGTH) return null;
  if (!/^[0-9a-f]+$/.test(prefix)) return null;
  // The delimiter must sit exactly after the fixed-width prefix, and there must
  // be a non-empty secret after it.
  if (key[API_KEY_VENDOR.length + API_KEY_PREFIX_LENGTH] !== '_') return null;
  if (key.length <= API_KEY_VENDOR.length + API_KEY_PREFIX_LENGTH + 1) return null;
  return prefix;
}
