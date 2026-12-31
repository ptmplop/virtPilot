import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useQuery } from '@/lib/query';
import type { SourceFile } from '@/lib/sourceFile';
import type { Iso } from '@/types';

const isosQuery = {
  queryKey: ['isos'],
  queryFn: async () => (await api.get<{ isos: Iso[]; unavailable: string[] }>('/api/isos')).data,
};

export const useIsos = () => useQuery({ ...isosQuery, select: (answer) => answer.isos });

/** Why some may be missing from the list: a sentence for each storage directory that can't be read. */
export const useIsosUnavailable = () => useQuery({ ...isosQuery, select: (answer) => answer.unavailable }).data ?? [];

export function useDeleteIso() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId }: SourceFile) => {
      await api.delete(`/api/isos/${encodeURIComponent(filename)}`, { params: { storageDirId } });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['isos'] }),
  });
}

export function useRenameIso() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId, name }: SourceFile & { name: string }) => {
      await api.patch(`/api/isos/${encodeURIComponent(filename)}`, { name }, { params: { storageDirId } });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['isos'] }),
  });
}

export function useUploadIso(onProgress?: (pct: number) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ file, displayName, storageDirId, signal }: { file: File; displayName?: string; storageDirId?: string; signal?: AbortSignal }) => {
      const form = new FormData();
      form.append('file', file);
      if (displayName?.trim()) form.append('name', displayName.trim());
      if (storageDirId) form.append('storageDirId', storageDirId);
      await api.post('/api/isos/upload', form, {
        signal,
        onUploadProgress: (e) => {
          if (e.total && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
        },
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['isos'] });
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
    },
  });
}

export function useDownloadIsoFromUrl() {
  return useMutation({
    mutationFn: async ({ url, filename, name, storageDirId }: { url: string; filename?: string; name?: string; storageDirId?: string }) => {
      const { data } = await api.post<{ jobId: string; filename: string }>('/api/isos/download', { url, filename, name, storageDirId });
      return data;
    },
  });
}

export function useCancelIsoDownload() {
  return useMutation({
    mutationFn: async (jobId: string) => {
      await api.delete(`/api/isos/download/${jobId}`);
    },
  });
}

export function useMoveIso() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ filename, storageDirId, to }: SourceFile & { to: string }) => {
      await api.post(`/api/isos/${encodeURIComponent(filename)}/move`, { storageDirId: to }, { params: { storageDirId } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['isos'] });
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
    },
  });
}
