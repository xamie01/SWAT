export const DASHBOARD_SNAPSHOT_PREFIX = 'swat:dashboard:snapshot:v1:';
export const LEGACY_DASHBOARD_SNAPSHOT_KEY = 'swat:dashboard:snapshot:v1';
export const ACTIVE_USER_KEY = 'swat:active-user-id';

const SENSITIVE_KEY_PREFIXES = [
  'swat:dashboard:',
  'swat-request-v1:',
  'swat-lp-request-v1:'
] as const;

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function dashboardSnapshotKey(userId: string): string {
  return `${DASHBOARD_SNAPSHOT_PREFIX}${userId}`;
}

function collectKeys(storage: StorageLike): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (k !== null) keys.push(k);
  }
  return keys;
}

/**
 * Removes all user-scoped cached dashboard snapshots and request state machines.
 * Called on logout and before establishing a different authenticated user's state.
 */
export function clearSwatUserStorage(
  storage: StorageLike | null | undefined = typeof window !== 'undefined' ? window.localStorage : null
): void {
  if (!storage) return;
  try {
    for (const key of collectKeys(storage)) {
      if (key === ACTIVE_USER_KEY || SENSITIVE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Storage access may be restricted in private browsing contexts.
  }
}

/**
 * Enforces single-user isolation on shared devices: removes legacy unscoped keys
 * and evicts cached state belonging to any user other than `userId`.
 */
export function syncActiveUserStorage(
  userId: string,
  storage: StorageLike | null | undefined = typeof window !== 'undefined' ? window.localStorage : null
): void {
  if (!storage || !userId) return;
  try {
    const previous = storage.getItem(ACTIVE_USER_KEY);
    storage.removeItem(LEGACY_DASHBOARD_SNAPSHOT_KEY);
    if (previous && previous !== userId) {
      clearSwatUserStorage(storage);
    } else {
      for (const key of collectKeys(storage)) {
        if (key.startsWith(DASHBOARD_SNAPSHOT_PREFIX) && key !== dashboardSnapshotKey(userId)) {
          storage.removeItem(key);
        }
        if (key.startsWith('swat-request-v1:') && !key.startsWith(`swat-request-v1:${userId}:`)) {
          storage.removeItem(key);
        }
        if (key.startsWith('swat-lp-request-v1:') && !key.startsWith(`swat-lp-request-v1:${userId}:`)) {
          storage.removeItem(key);
        }
      }
    }
    storage.setItem(ACTIVE_USER_KEY, userId);
  } catch {
    // Ignore storage quota/privacy errors.
  }
}
