import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useQuery } from '@/lib/query';
import type { SourceFile } from '@/lib/sourceFile';
import type { Template } from '@/types';

const templatesQuery = {
  queryKey: ['templates'],
  queryFn: async () => (await api.get<{ templates: Template[]; unavailable: string[] }>('/api/templates')).data,
};

export const useTemplates = () => useQuery({ ...templatesQuery, select: (answer) => answer.templates });

/** Why some may be missing from the list: a sentence for each storage directory that can't be read. */
export const useTemplatesUnavailable = () => useQuery({ ...templatesQuery, select: (answer) => answer.unavailable }).data ?? [];

export function useDeleteTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId, anyway }: SourceFile & { anyway?: boolean }) => {
      await api.delete(`/api/templates/${encodeURIComponent(filename)}`, { params: { storageDirId, ...(anyway ? { anyway } : {}) } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['templates'] });
      // Backend may have cleared templateSetDismissed if this delete emptied
      // the directory — refresh settings so the starter card can reappear.
      qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });
}

export function useRenameTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId, name }: SourceFile & { name: string }) => {
      await api.patch(`/api/templates/${encodeURIComponent(filename)}`, { name }, { params: { storageDirId } });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['templates'] }),
  });
}

export function useUploadTemplate(onProgress?: (pct: number) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ file, displayName, storageDirId, signal }: { file: File; displayName?: string; storageDirId?: string; signal?: AbortSignal }) => {
      const form = new FormData();
      form.append('file', file);
      if (displayName?.trim()) form.append('name', displayName.trim());
      if (storageDirId) form.append('storageDirId', storageDirId);
      await api.post('/api/templates/upload', form, {
        signal,
        onUploadProgress: (e) => {
          if (e.total && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
        },
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['templates'] });
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
    },
  });
}

export function useDownloadTemplateFromUrl() {
  return useMutation({
    mutationFn: async ({ url, filename, name, storageDirId }: { url: string; filename?: string; name?: string; storageDirId?: string }) => {
      const { data } = await api.post<{ jobId: string; filename: string }>('/api/templates/download', { url, filename, name, storageDirId });
      return data;
    },
  });
}

export function useCancelTemplateDownload() {
  return useMutation({
    mutationFn: async (jobId: string) => {
      await api.delete(`/api/templates/download/${jobId}`);
    },
  });
}

export function useMoveTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId, to, anyway }: SourceFile & { to: string; anyway?: boolean }) => {
      await api.post(`/api/templates/${encodeURIComponent(filename)}/move`, { storageDirId: to }, { params: { storageDirId, ...(anyway ? { anyway } : {}) } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['templates'] });
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
    },
  });
}
