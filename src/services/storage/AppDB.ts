/**
 * The app's own IndexedDB database for everything it persists (except raw run rows,
 * which stay in `sap-auditor-data` — see IndexedDBService).
 *
 *   records : the backup journal, one row per saved object, key [store, recordId]
 *   local   : device-only values that are never backed up (secrets, caches, UI
 *             position, deviceId, migration flag), key `key`
 *
 * Every call may throw (blocked, quota, SecurityError in a third-party frame).
 * Callers wrap them; the app must still render.
 */

export const APP_DB_NAME = 'sap-auditor-store';
const APP_DB_VERSION = 1;
export const RECORDS = 'records';
export const LOCAL = 'local';

/** A journal row as stored locally: the contract's BackupRecord plus bookkeeping. */
export interface StoredRecord {
  store: string;
  recordId: string;
  updatedAt: number;
  deviceId: string;
  deleted: boolean;
  schema: number;
  data: unknown;
  /** Changed and not yet confirmed stored remotely. */
  pending: boolean;
  /** Hash of the stable JSON of `data` (or of null for a tombstone). */
  hash: string;
  /** Length of the stable JSON, for batch sizing. */
  size: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openAppDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(APP_DB_NAME, APP_DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(RECORDS)) {
        db.createObjectStore(RECORDS, { keyPath: ['store', 'recordId'] });
      }
      if (!db.objectStoreNames.contains(LOCAL)) {
        db.createObjectStore(LOCAL, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer version (another tab) upgrade instead of blocking it.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function getAllRecords(): Promise<StoredRecord[]> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(RECORDS, 'readonly').objectStore(RECORDS).getAll();
    req.onsuccess = () => resolve(req.result as StoredRecord[]);
    req.onerror = () => reject(req.error);
  });
}

export async function getRecords(keys: Array<[string, string]>): Promise<Array<StoredRecord | undefined>> {
  const db = await openAppDB();
  const store = db.transaction(RECORDS, 'readonly').objectStore(RECORDS);
  return Promise.all(
    keys.map(
      (k) =>
        new Promise<StoredRecord | undefined>((resolve, reject) => {
          const req = store.get(k);
          req.onsuccess = () => resolve(req.result as StoredRecord | undefined);
          req.onerror = () => reject(req.error);
        }),
    ),
  );
}

export async function putRecords(records: StoredRecord[]): Promise<void> {
  if (records.length === 0) return;
  const db = await openAppDB();
  const tx = db.transaction(RECORDS, 'readwrite');
  const store = tx.objectStore(RECORDS);
  for (const r of records) store.put(r);
  await done(tx);
}

export async function getLocal<T = unknown>(key: string): Promise<T | undefined> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(LOCAL, 'readonly').objectStore(LOCAL).get(key);
    req.onsuccess = () => resolve((req.result as { value: T } | undefined)?.value);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllLocal(): Promise<Record<string, unknown>> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(LOCAL, 'readonly').objectStore(LOCAL).getAll();
    req.onsuccess = () => {
      const out: Record<string, unknown> = {};
      for (const row of req.result as Array<{ key: string; value: unknown }>) out[row.key] = row.value;
      resolve(out);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Write (or with `undefined`, remove) local values in one transaction. */
export async function setLocal(values: Record<string, unknown>): Promise<void> {
  const db = await openAppDB();
  const tx = db.transaction(LOCAL, 'readwrite');
  const store = tx.objectStore(LOCAL);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) store.delete(key);
    else store.put({ key, value });
  }
  await done(tx);
}
