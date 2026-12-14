/**
 * The backup journal (Reliability Shell backup contract v1, section 3).
 *
 * One record per saved object. A record is written — with a new `updatedAt` and
 * `pending: true` — only when the stable JSON of its content really changed.
 * Deletes are tombstones (`deleted: true, data: null`) and are kept.
 *
 * All writes go through one serial queue so a restore and a local save never
 * interleave. An in-memory index of every record's hash keeps "did it change?"
 * cheap without reading IndexedDB on every save.
 */
import { getAllRecords, getRecords, putRecords, type StoredRecord } from './AppDB';

/** Logical stores and the data version this build understands for each. */
export const STORE_SCHEMA: Record<string, number> = {
  projects: 1,
  runs: 1,
  'email-templates': 1,
  settings: 1,
  catalog: 1,
};

export interface BackupRecord {
  store: string;
  recordId: string;
  updatedAt: number;
  deviceId: string;
  deleted: boolean;
  schema: number;
  data: unknown;
}

interface Meta {
  hash: string;
  deleted: boolean;
  updatedAt: number;
  pending: boolean;
  size: number;
}

const key = (store: string, recordId: string) => `${store}\u0000${recordId}`;

// ── Stable JSON + hash ────────────────────────────────────────────────────────

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (v === undefined || typeof v === 'function') continue;
    parts.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/** 53-bit string hash (cyrb53), hex. Collisions are irrelevant at this scale. */
export function hashString(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function digest(data: unknown): { hash: string; size: number; json: string } {
  const json = stableStringify(data);
  return { hash: hashString(json), size: json.length, json };
}

// ── State ─────────────────────────────────────────────────────────────────────

let deviceId = '';
const meta = new Map<string, Meta>();
let queue: Promise<unknown> = Promise.resolve();

/** Run `job` after every earlier journal job. Errors are logged, never thrown into the chain. */
export function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job);
  queue = next.catch((err) => console.error('[journal]', err));
  return next;
}

/** Load the journal index. Returns every record (callers hydrate app state from it). */
export async function initJournal(device: string): Promise<StoredRecord[]> {
  deviceId = device;
  const all = await getAllRecords();
  meta.clear();
  for (const r of all) {
    meta.set(key(r.store, r.recordId), {
      hash: r.hash, deleted: r.deleted, updatedAt: r.updatedAt, pending: r.pending, size: r.size,
    });
  }
  return all;
}

export interface Change {
  store: string;
  recordId: string;
  /** Content, or `null` to delete (tombstone). */
  data: unknown | null;
}

/**
 * Apply saves and deletes. Only real content changes are written. Returns the
 * records that were written (and so are now pending).
 */
export function writeChanges(changes: Change[]): Promise<StoredRecord[]> {
  return enqueue(async () => {
    const out: StoredRecord[] = [];
    const now = Date.now();
    for (const c of changes) {
      const k = key(c.store, c.recordId);
      const m = meta.get(k);
      if (c.data === null) {
        if (!m || m.deleted) continue; // nothing to delete
        const d = digest(null);
        // Keep updatedAt strictly increasing for this record, even within one ms.
        const updatedAt = Math.max(now, m.updatedAt + 1);
        out.push({
          store: c.store, recordId: c.recordId, updatedAt, deviceId, deleted: true,
          schema: STORE_SCHEMA[c.store] ?? 1, data: null, pending: true, hash: d.hash, size: d.size,
        });
      } else {
        const d = digest(c.data);
        if (m && !m.deleted && m.hash === d.hash) continue; // same content: nothing happened
        const updatedAt = Math.max(now, (m?.updatedAt ?? 0) + 1);
        out.push({
          store: c.store, recordId: c.recordId, updatedAt, deviceId, deleted: false,
          // Store a plain, structured-cloneable copy, not the live state object.
          schema: STORE_SCHEMA[c.store] ?? 1, data: JSON.parse(d.json), pending: true, hash: d.hash, size: d.size,
        });
      }
    }
    if (out.length === 0) return out;
    await putRecords(out);
    for (const r of out) {
      meta.set(key(r.store, r.recordId), {
        hash: r.hash, deleted: r.deleted, updatedAt: r.updatedAt, pending: true, size: r.size,
      });
    }
    return out;
  });
}

/** Ids of live (non-deleted) records in a store. */
export function liveIds(store: string): string[] {
  const out: string[] = [];
  const prefix = `${store}\u0000`;
  for (const [k, m] of meta) if (k.startsWith(prefix) && !m.deleted) out.push(k.slice(prefix.length));
  return out;
}

export function journalStats(): { schema: Record<string, number>; count: number; newestUpdatedAt: number; pending: number } {
  let newest = 0;
  let pending = 0;
  for (const m of meta.values()) {
    if (m.updatedAt > newest) newest = m.updatedAt;
    if (m.pending) pending++;
  }
  return { schema: { ...STORE_SCHEMA }, count: meta.size, newestUpdatedAt: newest, pending };
}

export function countsByStore(): Record<string, { live: number; tombstones: number; pending: number }> {
  const out: Record<string, { live: number; tombstones: number; pending: number }> = {};
  for (const [k, m] of meta) {
    const store = k.split('\u0000')[0];
    const c = (out[store] ??= { live: 0, tombstones: 0, pending: 0 });
    if (m.deleted) c.tombstones++;
    else c.live++;
    if (m.pending) c.pending++;
  }
  return out;
}

/** Every pending record, full. */
export function getPending(): Promise<StoredRecord[]> {
  return enqueue(async () => {
    const keys: Array<[string, string]> = [];
    for (const [k, m] of meta) {
      if (!m.pending) continue;
      const [store, recordId] = k.split('\u0000');
      keys.push([store, recordId]);
    }
    if (keys.length === 0) return [];
    return (await getRecords(keys)).filter((r): r is StoredRecord => !!r && r.pending);
  });
}

/**
 * Shell confirmed these records are in SharePoint. Clear `pending` only where the
 * record still has the `updatedAt` that was sent (a newer change stays pending).
 */
export function markStored(sent: Array<{ store: string; recordId: string; updatedAt: number }>): Promise<number> {
  return enqueue(async () => {
    const candidates = sent.filter((s) => {
      const m = meta.get(key(s.store, s.recordId));
      return !!m && m.pending && m.updatedAt === s.updatedAt;
    });
    if (candidates.length === 0) return 0;
    const rows = await getRecords(candidates.map((s) => [s.store, s.recordId] as [string, string]));
    const updated: StoredRecord[] = [];
    rows.forEach((r, i) => {
      if (r && r.pending && r.updatedAt === candidates[i].updatedAt) updated.push({ ...r, pending: false });
    });
    await putRecords(updated);
    for (const r of updated) {
      const m = meta.get(key(r.store, r.recordId));
      if (m) m.pending = false;
    }
    return updated.length;
  });
}

// ── Restore ───────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStrArr = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Shape check of a live record's data. Returns a reason when it is not acceptable. */
function checkData(store: string, recordId: string, data: unknown): string | null {
  switch (store) {
    case 'projects':
      return isObj(data) && data.id === recordId && typeof data.name === 'string' && isStrArr(data.runIds)
        ? null : 'bad project shape';
    case 'runs':
      return isObj(data) && data.id === recordId && typeof data.projectId === 'string' && Array.isArray(data.aiFlags)
        ? null : 'bad run shape';
    case 'email-templates':
      return isObj(data) && data.id === recordId && typeof data.body === 'string' && typeof data.name === 'string'
        ? null : 'bad template shape';
    case 'catalog':
      return recordId === 'active' && isObj(data) && Array.isArray(data.rows) ? null : 'bad catalog shape';
    case 'settings':
      if (recordId === 'ai') return isObj(data) && typeof data.provider === 'string' ? null : 'bad ai settings';
      if (recordId === 'active-email-template') return isObj(data) && (data.id === null || typeof data.id === 'string') ? null : 'bad active template';
      if (/^model-(favorites|list)\./.test(recordId)) return isStrArr(data) ? null : 'bad model list';
      return 'unknown settings record';
    default:
      return 'unknown store';
  }
}

export interface RestoreResult {
  applied: number;
  skippedNewer: number;
  rejected: Array<{ store: string; recordId: string; reason: string }>;
  /** Records actually written, so the app can refresh its in-memory state. */
  written: StoredRecord[];
}

/**
 * Merge records from a backup. Never overwrites a local record whose updatedAt is
 * the same or newer. One bad record never stops the batch.
 */
export function applyRestore(input: unknown): Promise<RestoreResult> {
  return enqueue(async () => {
    const res: RestoreResult = { applied: 0, skippedNewer: 0, rejected: [], written: [] };
    const list = Array.isArray(input) ? input : [];
    const candidates: StoredRecord[] = [];
    for (const raw of list) {
      const store = isObj(raw) && typeof raw.store === 'string' ? raw.store : '?';
      const recordId = isObj(raw) && typeof raw.recordId === 'string' ? raw.recordId : '?';
      const reject = (reason: string) => res.rejected.push({ store, recordId, reason });
      if (!isObj(raw)) { reject('not an object'); continue; }
      if (!(store in STORE_SCHEMA)) { reject('unknown store'); continue; }
      if (!ID_RE.test(recordId)) { reject('bad recordId'); continue; }
      const { updatedAt, deleted, schema, deviceId: dev } = raw;
      if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) { reject('bad updatedAt'); continue; }
      if (typeof deleted !== 'boolean') { reject('bad deleted'); continue; }
      if (typeof schema !== 'number' || !Number.isInteger(schema) || schema < 1) { reject('bad schema'); continue; }
      if (schema > STORE_SCHEMA[store]) { reject('schema newer than app'); continue; }
      if (typeof dev !== 'string') { reject('bad deviceId'); continue; }
      const data = deleted ? null : raw.data;
      if (!deleted) {
        const bad = checkData(store, recordId, data);
        if (bad) { reject(bad); continue; }
      }
      const m = meta.get(key(store, recordId));
      if (m && m.updatedAt >= updatedAt) { res.skippedNewer++; continue; }
      const d = digest(data);
      candidates.push({
        store, recordId, updatedAt, deviceId: dev, deleted, schema,
        data: deleted ? null : JSON.parse(d.json), pending: false, hash: d.hash, size: d.size,
      });
    }
    // A batch may carry the same record twice: keep the newest.
    const newest = new Map<string, StoredRecord>();
    for (const r of candidates) {
      const k = key(r.store, r.recordId);
      const prev = newest.get(k);
      if (!prev || r.updatedAt > prev.updatedAt) newest.set(k, r);
      else res.skippedNewer++;
    }
    const toWrite = [...newest.values()];
    await putRecords(toWrite);
    for (const r of toWrite) {
      meta.set(key(r.store, r.recordId), {
        hash: r.hash, deleted: r.deleted, updatedAt: r.updatedAt, pending: false, size: r.size,
      });
    }
    res.applied = toWrite.length;
    res.written = toWrite;
    return res;
  });
}

export function toBackupRecord(r: StoredRecord): BackupRecord {
  return {
    store: r.store, recordId: r.recordId, updatedAt: r.updatedAt, deviceId: r.deviceId,
    deleted: r.deleted, schema: r.schema, data: r.deleted ? null : r.data,
  };
}
