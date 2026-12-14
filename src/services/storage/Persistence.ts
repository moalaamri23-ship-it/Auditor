/**
 * Where the app keeps its saved state.
 *
 * IndexedDB (`sap-auditor-store`) holds everything: backed-up objects in the journal
 * (see Journal.ts) and device-only values in `local`. Startup is async: `initPersistence()`
 * migrates old localStorage data once, loads the store and prefs, then the app renders.
 *
 * If IndexedDB cannot be used (blocked, quota, SecurityError in a third-party frame),
 * the app keeps working on its old localStorage keys exactly as before, keeps them,
 * and logs it. Nothing is lost on a failed migration.
 *
 * What is a record (backed up):
 *   projects/<id>            one per audit project
 *   runs/<id>                one per run, with results (minus transient hasDataInDB)
 *   email-templates/<id>     one per report email template
 *   settings/ai              AI provider, model, mode (no API key, no flow URL)
 *   settings/active-email-template
 *   settings/model-favorites.<provider>, settings/model-list.<provider>
 *   catalog/active           the user-uploaded failure catalog
 * Never backed up (local only): API key, OXY flow URL, model list cache, selected
 * project/run, deviceId. Raw uploaded rows stay in `sap-auditor-data` (re-uploadable).
 */
import type { AuditProject, AuditRun, EmailTemplate, AppState, AIConfig } from '../../types';
import { useStore } from '../../store/useStore';
import { STORAGE_KEYS } from '../../constants';
import { deleteRunData } from '../IndexedDBService';
import { openAppDB, getAllLocal, setLocal, getAllRecords, type StoredRecord } from './AppDB';
import { initJournal, writeChanges, liveIds, applyRestore, stableStringify, type Change, type RestoreResult } from './Journal';

/** Old localStorage keys, kept as the key names of prefs. */
const LS = {
  STORE: STORAGE_KEYS.STORE,
  CATALOG: STORAGE_KEYS.FAILURE_CATALOG_USER,
  MODEL_CACHE: 'auditor_models_cache',
  FAV_PREFIX: 'auditor_fav_',
  USER_MODELS_PREFIX: 'auditor_user_models_',
  /** Set while the app runs on localStorage because IndexedDB failed: re-migrate next time. */
  FALLBACK: 'sap-auditor-idb-fallback',
};
const MIGRATED_FLAG = 'migratedFromLocalStorage';

type Mode = 'idb' | 'localStorage' | 'memory';
let mode: Mode = 'memory';
export const storageMode = () => mode;

// ── Prefs: small values read synchronously by components ─────────────────────

const prefs = new Map<string, unknown>();

/** Where a pref lives in IndexedDB: a journal record, or a local-only value. */
function prefTarget(prefKey: string): { store: string; recordId: string } | { local: string } | null {
  if (prefKey === LS.CATALOG) return { store: 'catalog', recordId: 'active' };
  if (prefKey === LS.MODEL_CACHE) return { local: 'model-cache' };
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100);
  if (prefKey.startsWith(LS.FAV_PREFIX)) return { store: 'settings', recordId: `model-favorites.${safe(prefKey.slice(LS.FAV_PREFIX.length))}` };
  if (prefKey.startsWith(LS.USER_MODELS_PREFIX)) return { store: 'settings', recordId: `model-list.${safe(prefKey.slice(LS.USER_MODELS_PREFIX.length))}` };
  return null;
}

function prefKeyForRecord(store: string, recordId: string): string | null {
  if (store === 'catalog' && recordId === 'active') return LS.CATALOG;
  if (store === 'settings' && recordId.startsWith('model-favorites.')) return LS.FAV_PREFIX + recordId.slice('model-favorites.'.length);
  if (store === 'settings' && recordId.startsWith('model-list.')) return LS.USER_MODELS_PREFIX + recordId.slice('model-list.'.length);
  return null;
}

export function getPref<T>(prefKey: string): T | undefined {
  return prefs.get(prefKey) as T | undefined;
}

/** Save a pref (`null` removes it). Resolves when stored; never throws. */
export async function setPref(prefKey: string, value: unknown | null): Promise<void> {
  if (value === null) prefs.delete(prefKey);
  else prefs.set(prefKey, value);
  try {
    if (mode === 'localStorage') {
      if (value === null) localStorage.removeItem(prefKey);
      else localStorage.setItem(prefKey, JSON.stringify(value));
      markFallback();
      return;
    }
    if (mode !== 'idb') return;
    const t = prefTarget(prefKey);
    if (!t) return;
    if ('local' in t) await setLocal({ [t.local]: value === null ? undefined : value });
    else await saveChanges([{ store: t.store, recordId: t.recordId, data: value }]);
  } catch (err) {
    console.error('[storage] saving pref failed', prefKey, err);
  }
}

// ── App state <-> records ─────────────────────────────────────────────────────

type Persisted = Pick<AppState,
  'projects' | 'runs' | 'activeProjectId' | 'activeRunId' | 'aiConfig' | 'emailTemplates' | 'activeEmailTemplateId'>;

/** Run content that is backed up: hasDataInDB is per-page-load, not content. */
function runData(r: AuditRun): Omit<AuditRun, 'hasDataInDB'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { hasDataInDB, ...rest } = r;
  return rest;
}

/** AI settings that are backed up: never the API key or the flow URL. */
function aiData(c: AIConfig): Omit<AIConfig, 'apiKey' | 'aiRouterUrl'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { apiKey, aiRouterUrl, ...rest } = c;
  return rest;
}

function diffById<T extends { id: string }>(store: string, next: T[], prev: T[] | null, toData: (x: T) => unknown): Change[] {
  if (prev && next === prev) return [];
  const prevById = new Map((prev ?? []).map((x) => [x.id, x]));
  const out: Change[] = [];
  const seen = new Set<string>();
  for (const x of next) {
    seen.add(x.id);
    if (prevById.get(x.id) !== x) out.push({ store, recordId: x.id, data: toData(x) });
  }
  // Deleted objects become tombstones. With no previous state, compare to the journal.
  const before = prev ? [...prevById.keys()] : liveIds(store);
  for (const id of before) if (!seen.has(id)) out.push({ store, recordId: id, data: null });
  return out;
}

function stateChanges(s: Persisted, prev: Persisted | null): Change[] {
  const out: Change[] = [
    ...diffById('projects', s.projects, prev?.projects ?? null, (p) => p),
    ...diffById('runs', s.runs, prev?.runs ?? null, runData),
    ...diffById('email-templates', s.emailTemplates ?? [], prev?.emailTemplates ?? null, (t) => t),
  ];
  if (!prev || s.aiConfig !== prev.aiConfig) out.push({ store: 'settings', recordId: 'ai', data: aiData(s.aiConfig) });
  if (!prev || s.activeEmailTemplateId !== prev.activeEmailTemplateId) {
    out.push({ store: 'settings', recordId: 'active-email-template', data: { id: s.activeEmailTemplateId ?? null } });
  }
  return out;
}

function localValues(s: Persisted): Record<string, unknown> {
  return {
    secrets: { apiKey: s.aiConfig.apiKey ?? '', aiRouterUrl: s.aiConfig.aiRouterUrl ?? '' },
    ui: { activeProjectId: s.activeProjectId, activeRunId: s.activeRunId },
  };
}

/** Listeners told about every batch of records written by a local change. */
const changeListeners = new Set<(written: StoredRecord[]) => void>();
export function onLocalChange(fn: (written: StoredRecord[]) => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

async function saveChanges(changes: Change[]): Promise<void> {
  if (changes.length === 0) return;
  const written = await writeChanges(changes);
  if (written.length > 0) changeListeners.forEach((fn) => fn(written));
}

const pick = (s: AppState): Persisted => ({
  projects: s.projects, runs: s.runs, activeProjectId: s.activeProjectId, activeRunId: s.activeRunId,
  aiConfig: s.aiConfig, emailTemplates: s.emailTemplates, activeEmailTemplateId: s.activeEmailTemplateId,
});

function markFallback() {
  try { localStorage.setItem(LS.FALLBACK, '1'); } catch { /* nothing more we can do */ }
}

/** The old zustand-persist format, used only in localStorage fallback mode. */
function writeLegacyBlob(s: Persisted) {
  try {
    localStorage.setItem(LS.STORE, JSON.stringify({ state: s, version: 0 }));
    markFallback();
  } catch (err) {
    console.error('[storage] localStorage write failed', err);
  }
}

// ── Migration from localStorage ───────────────────────────────────────────────

interface LegacySnapshot {
  state: Partial<Persisted> & { emailTemplate?: string | null };
  prefs: Map<string, unknown>;
  keys: string[];
}

function readLegacy(): LegacySnapshot | null {
  let keys: string[];
  try {
    keys = Object.keys(localStorage).filter(
      (k) => k === LS.STORE || k === LS.CATALOG || k === LS.MODEL_CACHE
        || k.startsWith(LS.FAV_PREFIX) || k.startsWith(LS.USER_MODELS_PREFIX),
    );
  } catch {
    return null;
  }
  if (keys.length === 0) return null;
  const snap: LegacySnapshot = { state: {}, prefs: new Map(), keys };
  for (const k of keys) {
    let parsed: unknown;
    try { parsed = JSON.parse(localStorage.getItem(k) ?? 'null'); } catch { continue; }
    if (k === LS.STORE) {
      const st = (parsed as { state?: unknown } | null)?.state;
      if (st && typeof st === 'object') snap.state = st as LegacySnapshot['state'];
    } else if (parsed !== null && parsed !== undefined) {
      snap.prefs.set(k, parsed);
    }
  }
  return snap;
}

const DEFAULT_AI = (): AIConfig => useStore.getState().aiConfig;

/** Fill in defaults and the old single-template migration (was onRehydrateStorage). */
function normaliseLegacy(st: LegacySnapshot['state']): Persisted {
  const out: Persisted = {
    projects: Array.isArray(st.projects) ? st.projects : [],
    runs: Array.isArray(st.runs) ? st.runs : [],
    activeProjectId: st.activeProjectId ?? null,
    activeRunId: st.activeRunId ?? null,
    aiConfig: { ...DEFAULT_AI(), ...(st.aiConfig ?? {}) },
    emailTemplates: Array.isArray(st.emailTemplates) ? st.emailTemplates : [],
    activeEmailTemplateId: st.activeEmailTemplateId ?? null,
  };
  const legacy = typeof st.emailTemplate === 'string' ? st.emailTemplate.trim() : '';
  if (legacy && out.emailTemplates.length === 0) {
    const now = new Date().toISOString();
    const id = Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
    out.emailTemplates = [{ id, name: 'Custom (migrated)', body: st.emailTemplate as string, createdAt: now, updatedAt: now }];
    out.activeEmailTemplateId = id;
  }
  return out;
}

/** Write the localStorage copy into IndexedDB, read it back, compare. Throws on any mismatch. */
async function migrate(snap: LegacySnapshot): Promise<void> {
  const state = normaliseLegacy(snap.state);
  const changes = stateChanges(state, null);
  for (const [k, v] of snap.prefs) {
    const t = prefTarget(k);
    if (t && !('local' in t)) changes.push({ store: t.store, recordId: t.recordId, data: v });
  }
  // The localStorage copy is the truth: a catalog gone from it is gone.
  if (!snap.prefs.has(LS.CATALOG)) changes.push({ store: 'catalog', recordId: 'active', data: null });
  await writeChanges(changes);
  const local = localValues(state);
  if (snap.prefs.has(LS.MODEL_CACHE)) local['model-cache'] = snap.prefs.get(LS.MODEL_CACHE);
  await setLocal(local);

  // Read back and compare every value against what localStorage holds.
  const records = await getAllRecords();
  const byKey = new Map(records.map((r) => [`${r.store}/${r.recordId}`, r]));
  for (const c of changes) {
    const r = byKey.get(`${c.store}/${c.recordId}`);
    if (c.data === null) {
      if (r && !r.deleted) throw new Error(`migration check: ${c.store}/${c.recordId} not deleted`);
      continue;
    }
    if (!r || r.deleted || stableStringify(r.data) !== stableStringify(c.data)) {
      throw new Error(`migration check: ${c.store}/${c.recordId} differs`);
    }
  }
  const back = await getAllLocal();
  for (const [k, v] of Object.entries(local)) {
    if (stableStringify(back[k]) !== stableStringify(v)) throw new Error(`migration check: local ${k} differs`);
  }
  await setLocal({ [MIGRATED_FLAG]: Date.now() });
  // Only now remove the old keys.
  for (const k of snap.keys) localStorage.removeItem(k);
  localStorage.removeItem(LS.FALLBACK);
}

// ── Startup ───────────────────────────────────────────────────────────────────

function applyPrefProdRules(ai: AIConfig): AIConfig {
  // Production hides AI provider settings: AI always goes through Copilot via the
  // OXY Connection Flow URL, whatever provider was stored before.
  return import.meta.env.PROD ? { ...ai, provider: 'copilot' } : ai;
}

function hydrateFromRecords(records: StoredRecord[], local: Record<string, unknown>) {
  const live = records.filter((r) => !r.deleted);
  const of = <T,>(store: string) => live.filter((r) => r.store === store).map((r) => r.data as T);
  const settings = new Map(live.filter((r) => r.store === 'settings').map((r) => [r.recordId, r.data]));
  const secrets = (local.secrets ?? {}) as { apiKey?: string; aiRouterUrl?: string };
  const ui = (local.ui ?? {}) as { activeProjectId?: string | null; activeRunId?: string | null };

  const projects = of<AuditProject>('projects').sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  const runs = of<AuditRun>('runs')
    .map((r) => ({ ...r, hasDataInDB: false }))
    .sort((a, b) => (b.uploadedAt ?? '').localeCompare(a.uploadedAt ?? ''));
  const emailTemplates = of<EmailTemplate>('email-templates').sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  const ai = settings.get('ai') as Partial<AIConfig> | undefined;
  const activeTpl = settings.get('active-email-template') as { id: string | null } | undefined;

  const projectIds = new Set(projects.map((p) => p.id));
  const runIds = new Set(runs.map((r) => r.id));
  useStore.setState({
    projects,
    runs,
    emailTemplates,
    activeEmailTemplateId: activeTpl?.id ?? null,
    aiConfig: applyPrefProdRules({
      ...DEFAULT_AI(), ...(ai ?? {}), apiKey: secrets.apiKey ?? '', aiRouterUrl: secrets.aiRouterUrl ?? '',
    }),
    activeProjectId: ui.activeProjectId && projectIds.has(ui.activeProjectId) ? ui.activeProjectId : null,
    activeRunId: ui.activeRunId && runIds.has(ui.activeRunId) ? ui.activeRunId : null,
  });

  prefs.clear();
  for (const r of live) {
    const k = prefKeyForRecord(r.store, r.recordId);
    if (k) prefs.set(k, r.data);
  }
  if (local['model-cache'] !== undefined) prefs.set(LS.MODEL_CACHE, local['model-cache']);
}

function hydrateFromLegacy(snap: LegacySnapshot | null) {
  const state = normaliseLegacy(snap?.state ?? {});
  useStore.setState({
    ...state,
    aiConfig: applyPrefProdRules(state.aiConfig),
    runs: state.runs.map((r) => ({ ...r, hasDataInDB: false })),
  });
  prefs.clear();
  for (const [k, v] of snap?.prefs ?? []) prefs.set(k, v);
}

let unsubscribe: (() => void) | null = null;

function subscribe() {
  unsubscribe?.();
  unsubscribe = useStore.subscribe((s, prevFull) => {
    const next = pick(s);
    const prev = pick(prevFull);
    if (mode === 'localStorage') {
      const changed = (Object.keys(next) as Array<keyof Persisted>).some((k) => next[k] !== prev[k]);
      if (changed) writeLegacyBlob(next);
      return;
    }
    if (mode !== 'idb') return;
    saveChanges(stateChanges(next, prev)).catch((err) => console.error('[storage] save failed', err));
    if (next.aiConfig !== prev.aiConfig || next.activeProjectId !== prev.activeProjectId || next.activeRunId !== prev.activeRunId) {
      setLocal(localValues(next)).catch((err) => console.error('[storage] local save failed', err));
    }
  });
}

let device = '';
export const getDeviceId = () => device;

/** Load all saved state before first render. Never throws. */
export async function initPersistence(): Promise<Mode> {
  let legacy: LegacySnapshot | null = null;
  try { legacy = readLegacy(); } catch { legacy = null; }

  try {
    await openAppDB();
    const local = await getAllLocal();
    device = typeof local.deviceId === 'string' ? local.deviceId : crypto.randomUUID();
    if (local.deviceId !== device) await setLocal({ deviceId: device });
    await initJournal(device);

    let fallbackWasUsed = false;
    try { fallbackWasUsed = localStorage.getItem(LS.FALLBACK) === '1'; } catch { /* ignore */ }

    if (legacy && (!local[MIGRATED_FLAG] || fallbackWasUsed)) {
      try {
        await migrate(legacy);
        console.info('[storage] migrated localStorage data to IndexedDB');
      } catch (err) {
        console.error('[storage] migration to IndexedDB failed; staying on localStorage', err);
        mode = 'localStorage';
        hydrateFromLegacy(legacy);
        subscribe();
        return mode;
      }
    } else if (legacy) {
      // Already migrated earlier: these are leftovers from a removal that did not finish.
      try { for (const k of legacy.keys) localStorage.removeItem(k); } catch { /* ignore */ }
    }

    mode = 'idb';
    hydrateFromRecords(await getAllRecords(), await getAllLocal());
    subscribe();
    return mode;
  } catch (err) {
    console.error('[storage] IndexedDB unavailable; using localStorage', err);
    try {
      localStorage.getItem(LS.STORE);
      mode = 'localStorage';
    } catch {
      mode = 'memory';
    }
    hydrateFromLegacy(legacy);
    subscribe();
    return mode;
  }
}

// ── Restore from backup ───────────────────────────────────────────────────────

const restoreListeners = new Set<(written: StoredRecord[]) => void>();
export function onRestored(fn: (written: StoredRecord[]) => void): () => void {
  restoreListeners.add(fn);
  return () => restoreListeners.delete(fn);
}

function patchById<T extends { id: string }>(list: T[], written: StoredRecord[], store: string, map: (d: T, old?: T) => T): T[] {
  const mine = written.filter((r) => r.store === store);
  if (mine.length === 0) return list;
  const byId = new Map(list.map((x) => [x.id, x]));
  const out = [...list];
  for (const r of mine) {
    const i = out.findIndex((x) => x.id === r.recordId);
    if (r.deleted) {
      if (i >= 0) out.splice(i, 1);
    } else {
      const next = map(r.data as T, byId.get(r.recordId));
      if (i >= 0) out[i] = next;
      else out.unshift(next);
    }
  }
  return out;
}

/** Apply a restore batch from Shell, then refresh the in-memory state. */
export async function restoreRecords(records: unknown): Promise<Omit<RestoreResult, 'written'>> {
  if (mode !== 'idb') {
    const list = Array.isArray(records) ? records : [];
    return {
      applied: 0, skippedNewer: 0,
      rejected: list.map((r) => ({
        store: String((r as { store?: unknown })?.store ?? '?'),
        recordId: String((r as { recordId?: unknown })?.recordId ?? '?'),
        reason: 'app storage unavailable',
      })),
    };
  }
  const res = await applyRestore(records);
  const w = res.written;
  if (w.length > 0) {
    useStore.setState((s) => {
      const projects = patchById(s.projects, w, 'projects', (d) => d);
      const runs = patchById(s.runs, w, 'runs', (d, old) => ({ ...d, hasDataInDB: old?.hasDataInDB ?? false }));
      const emailTemplates = patchById(s.emailTemplates ?? [], w, 'email-templates', (d) => d);
      const patch: Partial<AppState> = { projects, runs, emailTemplates };
      for (const r of w.filter((x) => x.store === 'settings')) {
        if (r.recordId === 'ai' && !r.deleted) {
          patch.aiConfig = applyPrefProdRules({ ...s.aiConfig, ...(r.data as Partial<AIConfig>), apiKey: s.aiConfig.apiKey, aiRouterUrl: s.aiConfig.aiRouterUrl });
        }
        if (r.recordId === 'active-email-template') {
          patch.activeEmailTemplateId = r.deleted ? null : (r.data as { id: string | null }).id;
        }
      }
      if (s.activeProjectId && !projects.some((p) => p.id === s.activeProjectId)) patch.activeProjectId = null;
      if (s.activeRunId && !runs.some((r) => r.id === s.activeRunId)) patch.activeRunId = null;
      return patch;
    });
    for (const r of w) {
      const k = prefKeyForRecord(r.store, r.recordId);
      if (k) {
        if (r.deleted) prefs.delete(k);
        else prefs.set(k, r.data);
      }
      if (r.store === 'runs' && r.deleted) deleteRunData(r.recordId);
    }
    restoreListeners.forEach((fn) => fn(w));
  }
  return { applied: res.applied, skippedNewer: res.skippedNewer, rejected: res.rejected };
}
