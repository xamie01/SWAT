import { describe, expect, it } from 'vitest';
import {
  ACTIVE_USER_KEY,
  LEGACY_DASHBOARD_SNAPSHOT_KEY,
  clearSwatUserStorage,
  dashboardSnapshotKey,
  syncActiveUserStorage,
  type StorageLike
} from './client-storage.js';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    }
  };
}

describe('client storage isolation', () => {
  it('clears all swat:dashboard:*, swat-request-v1:*, and swat-lp-request-v1:* keys on logout while preserving theme', () => {
    const storage = createMemoryStorage({
      [LEGACY_DASHBOARD_SNAPSHOT_KEY]: '{"stale":true}',
      [dashboardSnapshotKey('user-1')]: '{"userId":"user-1"}',
      'swat-request-v1:user-1:withdrawal:solana': '{}',
      'swat-lp-request-v1:user-1:lp-acquire:entry': '{}',
      [ACTIVE_USER_KEY]: 'user-1',
      wake_theme: 'dark'
    });

    clearSwatUserStorage(storage);

    expect(storage.getItem(LEGACY_DASHBOARD_SNAPSHOT_KEY)).toBeNull();
    expect(storage.getItem(dashboardSnapshotKey('user-1'))).toBeNull();
    expect(storage.getItem('swat-request-v1:user-1:withdrawal:solana')).toBeNull();
    expect(storage.getItem('swat-lp-request-v1:user-1:lp-acquire:entry')).toBeNull();
    expect(storage.getItem(ACTIVE_USER_KEY)).toBeNull();
    expect(storage.getItem('wake_theme')).toBe('dark');
  });

  it('evicts prior user snapshots and request keys when session switches users', () => {
    const storage = createMemoryStorage({
      [LEGACY_DASHBOARD_SNAPSHOT_KEY]: '{"legacy":true}',
      [dashboardSnapshotKey('alice')]: '{"userId":"alice"}',
      'swat-request-v1:alice:withdrawal:solana': '{}',
      'swat-lp-request-v1:alice:lp-acquire:entry': '{}',
      [ACTIVE_USER_KEY]: 'alice'
    });

    syncActiveUserStorage('bob', storage);

    expect(storage.getItem(LEGACY_DASHBOARD_SNAPSHOT_KEY)).toBeNull();
    expect(storage.getItem(dashboardSnapshotKey('alice'))).toBeNull();
    expect(storage.getItem('swat-request-v1:alice:withdrawal:solana')).toBeNull();
    expect(storage.getItem('swat-lp-request-v1:alice:lp-acquire:entry')).toBeNull();
    expect(storage.getItem(ACTIVE_USER_KEY)).toBe('bob');
  });
});
