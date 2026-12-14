/**
 * App side of the Reliability Shell backup (contract v1, section 4).
 *
 * The app never uploads. It hands changed journal records to Shell over postMessage
 * and applies the records Shell restores. Only when framed; only Shell's origin and
 * window.parent are listened to. No timers, no polling: it sends on load (hello),
 * when Shell's state becomes ok/locked, and right after a real local change.
 */
import { getPending, journalStats, markStored, toBackupRecord, type BackupRecord } from './Journal';
import type { StoredRecord } from './AppDB';
import { onLocalChange, restoreRecords, storageMode } from './Persistence';

const SHELL_ORIGIN = 'https://relshell.moalaamri23.workers.dev';
/** The deployed Shell, or a Shell run locally while developing it. */
const isShell = (o: string) => o === SHELL_ORIGIN || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

const MAX_RECORDS = 200;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_RECORD_BYTES = 50 * 1024 * 1024;

const framed = typeof window !== 'undefined' && window.parent !== window;
let shellState = 'off-no-teams';
/**
 * Exact origin to post to: the embedding Shell when the browser tells us
 * (ancestorOrigins), then whatever origin Shell speaks from. Without either, the
 * deployed Shell in production and '*' in dev (Shell re-checks the origin).
 */
let target = (() => {
  try {
    const parent = window.location.ancestorOrigins?.[0];
    if (parent && isShell(parent)) return parent;
  } catch { /* not available */ }
  return import.meta.env.PROD ? SHELL_ORIGIN : '*';
})();

/** What each batch carried, to resolve backupAck (which names recordIds only). */
const batches = new Map<string, Array<{ store: string; recordId: string; updatedAt: number }>>();
/** `store/recordId@updatedAt` already handed over this session (queued or rejected). */
const sent = new Set<string>();
let oversizeWarned = false;

const sentKey = (r: { store: string; recordId: string; updatedAt: number }) => `${r.store}/${r.recordId}@${r.updatedAt}`;
const canSend = () => framed && (shellState === 'ok' || shellState === 'locked');

function post(m: object) {
  if (!framed) return;
  try {
    window.parent.postMessage(m, target);
  } catch (err) {
    console.warn('[backup] postMessage failed', err);
  }
}

function hello() {
  post({ cfg: 'backupHello', v: 1, ...journalStats() });
}

function send(records: StoredRecord[]) {
  if (!canSend()) return;
  const fresh = records.filter((r) => r.pending && !sent.has(sentKey(r)));
  let batch: BackupRecord[] = [];
  let meta: Array<{ store: string; recordId: string; updatedAt: number }> = [];
  let bytes = 0;
  const flush = () => {
    if (batch.length === 0) return;
    const batchId = crypto.randomUUID();
    batches.set(batchId, meta);
    post({ cfg: 'backupPut', v: 1, batchId, records: batch });
    batch = [];
    meta = [];
    bytes = 0;
  };
  for (const r of fresh) {
    if (r.size > MAX_RECORD_BYTES) {
      sent.add(sentKey(r));
      if (!oversizeWarned) {
        oversizeWarned = true;
        const msg = `A saved item (${r.store}) is larger than 50 MB and is not backed up to SharePoint.`;
        console.warn('[backup]', msg, r.recordId);
        try { window.alert(msg); } catch { /* ignore */ }
      }
      continue;
    }
    if (batch.length >= MAX_RECORDS || (batch.length > 0 && bytes + r.size > MAX_BYTES)) flush();
    batch.push(toBackupRecord(r));
    meta.push({ store: r.store, recordId: r.recordId, updatedAt: r.updatedAt });
    sent.add(sentKey(r));
    bytes += r.size;
  }
  flush();
}

async function flushAllPending() {
  if (!canSend()) return;
  try {
    send(await getPending());
  } catch (err) {
    console.warn('[backup] reading pending records failed', err);
  }
}

async function onMessage(e: MessageEvent) {
  if (e.source !== window.parent || !isShell(e.origin)) return;
  const m = e.data as Record<string, unknown> | null;
  if (!m || typeof m !== 'object' || m.v !== 1 || typeof m.cfg !== 'string') return;
  target = e.origin;

  if (m.cfg === 'backupState' && typeof m.state === 'string') {
    shellState = m.state;
    if (canSend()) await flushAllPending();
    return;
  }

  if (m.cfg === 'backupAck' && typeof m.batchId === 'string') {
    const carried = batches.get(m.batchId);
    if (!carried) return;
    const ids = new Set(Array.isArray(m.recordIds) ? m.recordIds.filter((x): x is string => typeof x === 'string') : []);
    const acked = carried.filter((c) => ids.has(c.recordId));
    if (m.state === 'stored') {
      await markStored(acked);
    } else if (m.state === 'rejected') {
      // Do not resend unchanged: they stay in `sent` for this updatedAt.
      console.warn('[backup] Shell rejected records', acked.map((a) => `${a.store}/${a.recordId}`), m.reason ?? '');
    }
    // 'queued': safe in Shell's queue; keep pending until 'stored'.
    if (acked.length === carried.length && m.state !== 'queued') batches.delete(m.batchId);
    return;
  }

  if (m.cfg === 'backupRestore' && typeof m.restoreId === 'string') {
    let result: { applied: number; skippedNewer: number; rejected: Array<{ store: string; recordId: string; reason: string }> };
    try {
      result = await restoreRecords(m.records);
    } catch (err) {
      console.error('[backup] restore failed', err);
      const list = Array.isArray(m.records) ? (m.records as Array<Record<string, unknown>>) : [];
      result = {
        applied: 0, skippedNewer: 0,
        rejected: list.map((r) => ({ store: String(r?.store ?? '?'), recordId: String(r?.recordId ?? '?'), reason: 'apply failed' })),
      };
    }
    post({ cfg: 'backupRestoreAck', v: 1, restoreId: m.restoreId, ...result });
  }
}

let started = false;

/** Start after persistence is loaded. Does nothing standalone or without IndexedDB. */
export function startBackupBridge() {
  if (started || !framed || storageMode() !== 'idb') return;
  started = true;
  window.addEventListener('message', (e) => { onMessage(e).catch((err) => console.warn('[backup]', err)); });
  onLocalChange((written) => send(written));
  hello();
}

/** Test hook: current Shell state and batches in flight. */
export const backupDebug = () => ({ framed, shellState, target, batches: batches.size, sent: sent.size });
