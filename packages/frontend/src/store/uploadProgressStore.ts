import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { TemplateSetItem } from '@/data/templateSets';
import type { DownloadJob } from '@/types';

export interface ActiveJob {
  jobId: string;
  job: DownloadJob;
}

/** As in the API's addresses. */
export type DownloadKind = 'isos' | 'templates';

// Per-item state for the starter template-set bulk download. Lives in the
// store (not the component) so the run survives navigation away from the
// Templates page — same pattern as the single-template/single-ISO download
// state above.
export interface TemplateBulkState {
  index: number;             // 0-based index of the item currently being processed
  total: number;
  current: TemplateSetItem;
  jobId: string | null;      // backend job id (for cancel)
  job: DownloadJob | null;      // latest poll result for the current item
  succeeded: number;
  failed: number;
}

interface UploadProgressState {
  templateUploadPct: number | null;
  templateUploadName: string;
  templateUploadAbort: (() => void) | null;
  isoUploadPct: number | null;
  isoUploadName: string;
  isoUploadAbort: (() => void) | null;
  /** What the server is fetching by URL, in the order it was asked to. */
  downloads: Record<DownloadKind, ActiveJob[]>;
  templateBulk: TemplateBulkState | null;
  templateBulkCancelled: boolean;

  setTemplateUploadPct: (pct: number | null) => void;
  setTemplateUploadName: (name: string) => void;
  setTemplateUploadAbort: (fn: (() => void) | null) => void;

  setIsoUploadPct: (pct: number | null) => void;
  setIsoUploadName: (name: string) => void;
  setIsoUploadAbort: (fn: (() => void) | null) => void;

  /** Adds one, or says how far it is. */
  putDownload: (kind: DownloadKind, active: ActiveJob) => void;
  dropDownload: (kind: DownloadKind, jobId: string) => void;

  setTemplateBulk: (b: TemplateBulkState | null) => void;
  updateTemplateBulk: (updater: (prev: TemplateBulkState | null) => TemplateBulkState | null) => void;
  setTemplateBulkCancelled: (cancelled: boolean) => void;
}

// `templateBulk` is the only field we persist to localStorage. The rest are
// transient (single-job progress, abort fns) and would either be meaningless
// or non-serializable across reloads. Persisting `templateBulk` lets the
// orchestrator in lib/templateSetDownloader.ts resume a partially-completed
// starter-set run after a full page reload, tab close + reopen, or browser
// restart — the in-memory-only fix shipped in v1.19.1 only survived SPA
// navigation and silently halted on full reload.
export const useUploadProgressStore = create<UploadProgressState>()(
  persist(
    (set) => ({
      templateUploadPct: null,
      templateUploadName: '',
      templateUploadAbort: null,
      isoUploadPct: null,
      isoUploadName: '',
      isoUploadAbort: null,
      downloads: { isos: [], templates: [] },
      templateBulk: null,
      templateBulkCancelled: false,

      setTemplateUploadPct: (pct) => set({ templateUploadPct: pct }),
      setTemplateUploadName: (name) => set({ templateUploadName: name }),
      setTemplateUploadAbort: (fn) => set({ templateUploadAbort: fn }),

      setIsoUploadPct: (pct) => set({ isoUploadPct: pct }),
      setIsoUploadName: (name) => set({ isoUploadName: name }),
      setIsoUploadAbort: (fn) => set({ isoUploadAbort: fn }),

      putDownload: (kind, active) => set(({ downloads }) => {
        const there = downloads[kind];
        const known = there.some((d) => d.jobId === active.jobId);
        return { downloads: { ...downloads, [kind]: known ? there.map((d) => (d.jobId === active.jobId ? active : d)) : [...there, active] } };
      }),
      dropDownload: (kind, jobId) => set(({ downloads }) => ({
        downloads: { ...downloads, [kind]: downloads[kind].filter((d) => d.jobId !== jobId) },
      })),

      setTemplateBulk: (b) => set({ templateBulk: b }),
      updateTemplateBulk: (updater) => set((s) => ({ templateBulk: updater(s.templateBulk) })),
      setTemplateBulkCancelled: (cancelled) => set({ templateBulkCancelled: cancelled }),
    }),
    {
      name: 'virtpilot-upload-progress',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ templateBulk: state.templateBulk }),
    },
  ),
);
