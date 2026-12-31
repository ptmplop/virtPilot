import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useQuery } from '@/lib/query';
import type { StorageDir, StorageDirPurpose, StorageDirWithUsage } from '@/types';

export function useStorageDirs() {
  return useQuery({
    queryKey: ['storage-dirs'],
    queryFn: async () => {
      const { data } = await api.get<{ dirs: StorageDirWithUsage[] }>('/api/storage/dirs');
      return data.dirs;
    },
    // A volume can go away, or come back, at any time.
    refetchInterval: 15_000,
  });
}

interface SetDefault {
  templates?: boolean;
  isos?: boolean;
  vmDisks?: boolean;
}

export function useCreateStorageDir() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { name: string; path: string; purposes: StorageDirPurpose[]; setDefault?: SetDefault }) => {
      // Backend returns { dir, warnings } — warnings are non-fatal advisories
      // (typically ownership mismatches) the dialog passes to the user as
      // toasts so they can fix them before VM-create stumbles into EACCES.
      const { data } = await api.post<{ dir: StorageDir; warnings: string[] }>('/api/storage/dirs', input);
      return data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
      qc.invalidateQueries({ queryKey: ['templates'] });
      qc.invalidateQueries({ queryKey: ['isos'] });
    },
  });
}

export function useUpdateStorageDir() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...input }: { id: string; name?: string; purposes?: StorageDirPurpose[]; setDefault?: SetDefault; withoutMount?: boolean }) => {
      const { data } = await api.patch<{ dir: StorageDir }>(`/api/storage/dirs/${id}`, input);
      return data.dir;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
      qc.invalidateQueries({ queryKey: ['templates'] });
      qc.invalidateQueries({ queryKey: ['isos'] });
    },
  });
}

export function useDeleteStorageDir() {
  const qc = useQueryClient();
  return useMutation({
    /** `keepFiles` once the user has been told what is in it. Without, one with templates or ISOs is refused. */
    mutationFn: async ({ id, keepFiles }: { id: string; keepFiles: boolean }) => {
      await api.delete(`/api/storage/dirs/${id}`, { params: keepFiles ? { keepFiles } : {} });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
      qc.invalidateQueries({ queryKey: ['templates'] });
      qc.invalidateQueries({ queryKey: ['isos'] });
    },
  });
}
