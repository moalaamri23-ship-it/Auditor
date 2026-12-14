import { create } from 'zustand';
import type {
  AppState, AuditProject, AuditRun, AuditType, AuditPeriod,
  ParsedFile, AIConfig, Screen, EmailTemplate,
} from '../types';
import { EMPTY_FILTERS } from '../types';
// Saved state is loaded and written by services/storage/Persistence.ts (IndexedDB).
import { deleteRunData } from '../services/IndexedDBService';

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
}

export const useStore = create<AppState>()(
    (set, get) => ({
      // ── Persisted state ─────────────────────────────
      projects: [],
      runs: [],
      activeProjectId: null,
      activeRunId: null,
      aiConfig: {
        // Production uses Copilot through the OXY Connection Flow only.
        provider: import.meta.env.PROD ? 'copilot' : 'gemini',
        apiKey: '',
        modelId: import.meta.env.PROD ? '' : 'gemini-2.0-flash',
        aiRouterUrl: '',
      },
      reportingEmails: {},
      emailTemplate: null,
      emailTemplates: [],
      activeEmailTemplateId: null,

      // ── Transient UI state (reset on load) ──────────
      currentScreen: 'projects' as Screen,
      isLoading: false,
      loadingMessage: '',

      // ── Project actions ─────────────────────────────
      importProject: (project: AuditProject, runs: AuditRun[]) => {
        set((state) => ({
          projects: [project, ...state.projects],
          runs: [...runs, ...state.runs],
          activeProjectId: project.id,
          activeRunId: null,
        }));
      },

      createProject: (input: {
        name: string;
        type: AuditType;
        period: AuditPeriod;
        bankPattern?: string;
      }): string => {
        const id = generateId();
        const project: AuditProject = {
          id,
          name: input.name.trim() || 'Untitled Audit',
          type: input.type,
          period: input.period,
          bankPattern: input.type === 'SINGLE_BANK' ? (input.bankPattern ?? '').trim() : undefined,
          createdAt: new Date().toISOString(),
          runIds: [],
        };
        set((state) => ({
          projects: [project, ...state.projects],
          activeProjectId: id,
          activeRunId: null,
        }));
        return id;
      },

      updateProject: (id: string, updates: Partial<AuditProject>) => {
        set((state) => ({
          projects: state.projects.map((p) => (p.id === id ? { ...p, ...updates } : p)),
        }));
      },

      deleteProject: (id: string) => {
        const runIds = get().projects.find((p) => p.id === id)?.runIds ?? [];
        for (const runId of runIds) deleteRunData(runId);
        set((state) => ({
          projects: state.projects.filter((p) => p.id !== id),
          runs: state.runs.filter((r) => !runIds.includes(r.id)),
          activeProjectId: state.activeProjectId === id ? null : state.activeProjectId,
          activeRunId: runIds.includes(state.activeRunId ?? '') ? null : state.activeRunId,
          currentScreen:
            state.activeProjectId === id ? 'projects' : state.currentScreen,
        }));
      },

      setActiveProject: (id: string | null) => {
        set({ activeProjectId: id, activeRunId: null });
      },

      // ── Run actions ─────────────────────────────────
      createRun: (input: { projectId: string; periodLabel: string; file: ParsedFile }): string => {
        const id = generateId();
        const project = get().projects.find((p) => p.id === input.projectId);
        const runIndex = (project?.runIds.length ?? 0) + 1;
        const run: AuditRun = {
          id,
          projectId: input.projectId,
          runIndex,
          periodLabel: input.periodLabel.trim() || `Run ${runIndex}`,
          name: input.file.fileName.replace(/\.(xlsx?|csv)$/i, ''),
          fileName: input.file.fileName,
          fileSize: input.file.fileSize,
          uploadedAt: new Date().toISOString(),
          lastAnalysedAt: null,
          columnMap: {},
          validationReport: null,
          dataProfile: null,
          ruleChecks: null,
          aiFlags: [],
          aiFlagSummary: null,
          stage: 'uploaded',
          hasDataInDB: false,
          analysisFilters: EMPTY_FILTERS,
          chartCache: null,
        };
        set((state) => ({
          runs: [run, ...state.runs],
          projects: state.projects.map((p) =>
            p.id === input.projectId ? { ...p, runIds: [...p.runIds, id] } : p
          ),
          activeRunId: id,
        }));
        return id;
      },

      updateRun: (id: string, updates: Partial<AuditRun>) => {
        set((state) => ({
          runs: state.runs.map((r) => (r.id === id ? { ...r, ...updates } : r)),
        }));
      },

      deleteRun: (id: string) => {
        deleteRunData(id);
        set((state) => {
          const run = state.runs.find((r) => r.id === id);
          return {
            runs: state.runs.filter((r) => r.id !== id),
            projects: state.projects.map((p) =>
              p.id === run?.projectId
                ? { ...p, runIds: p.runIds.filter((rid) => rid !== id) }
                : p
            ),
            activeRunId: state.activeRunId === id ? null : state.activeRunId,
          };
        });
      },

      setActiveRun: (id: string | null) => {
        set({ activeRunId: id });
      },

      // ── UI actions ──────────────────────────────────
      setScreen: (screen: Screen) => {
        set({ currentScreen: screen });
      },

      setLoading: (loading: boolean, message = '') => {
        set({ isLoading: loading, loadingMessage: message });
      },

      updateAIConfig: (config: Partial<AIConfig>) => {
        set((state) => ({ aiConfig: { ...state.aiConfig, ...config } }));
      },

      setReportingEmail: (workCenter: string, email: string) => {
        set((state) => ({
          reportingEmails: { ...state.reportingEmails, [workCenter]: email },
        }));
      },

      setEmailTemplate: (template: string | null) => {
        set({ emailTemplate: template });
      },

      // ── Multi-template actions ──────────────────────
      addEmailTemplate: (name: string, body: string): string => {
        const id = generateId();
        const now = new Date().toISOString();
        const tpl: EmailTemplate = {
          id,
          name: name.trim() || `Template ${(get().emailTemplates?.length ?? 0) + 1}`,
          body,
          createdAt: now,
          updatedAt: now,
        };
        set((state) => ({
          emailTemplates: [...(state.emailTemplates ?? []), tpl],
          activeEmailTemplateId: id,
        }));
        return id;
      },

      updateEmailTemplate: (id: string, updates: Partial<Pick<EmailTemplate, 'name' | 'body'>>) => {
        set((state) => ({
          emailTemplates: (state.emailTemplates ?? []).map((t) =>
            t.id === id ? { ...t, ...updates, updatedAt: new Date().toISOString() } : t
          ),
        }));
      },

      deleteEmailTemplate: (id: string) => {
        set((state) => {
          const remaining = (state.emailTemplates ?? []).filter((t) => t.id !== id);
          return {
            emailTemplates: remaining,
            activeEmailTemplateId:
              state.activeEmailTemplateId === id ? null : state.activeEmailTemplateId,
          };
        });
      },

      setActiveEmailTemplate: (id: string | null) => {
        set({ activeEmailTemplateId: id });
      },
    })
);

// ─────────────────────────────────────────────
// Convenience selectors
// ─────────────────────────────────────────────

export function useActiveProject(): AuditProject | null {
  const projects = useStore((s) => s.projects);
  const activeProjectId = useStore((s) => s.activeProjectId);
  return projects.find((p) => p.id === activeProjectId) ?? null;
}

export function useActiveRun(): AuditRun | null {
  const runs = useStore((s) => s.runs);
  const activeRunId = useStore((s) => s.activeRunId);
  return runs.find((r) => r.id === activeRunId) ?? null;
}

export function useRunsForProject(projectId: string | null): AuditRun[] {
  const runs = useStore((s) => s.runs);
  if (!projectId) return [];
  return runs
    .filter((r) => r.projectId === projectId)
    .sort((a, b) => a.runIndex - b.runIndex);
}
