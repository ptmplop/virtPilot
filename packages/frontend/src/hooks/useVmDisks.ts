import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, failureToast } from '@/lib/api';
import { useQuery } from '@/lib/query';
import { KEYS as VM_KEYS } from '@/hooks/useVms';
import type { VmDiskFile } from '@/types';

export function useVmDisks(opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['vm-disks'],
    enabled: opts.enabled ?? true,
    queryFn: async () => {
      const { data } = await api.get<{ disks: VmDiskFile[] }>('/api/vms/disks');
      return data.disks;
    },
    refetchInterval: 10_000,
  });
}

/** What there is to say about a disk's file under its row: what is wrong with it, and who else needs it. */
export const notesOnDiskFile = ({ problem, usedBy }: VmDiskFile): string[] => [
  ...(problem ? [problem] : []),
  ...(usedBy ? [`${usedBy.join(', ')} ${usedBy.length === 1 ? 'has' : 'have'} a disk on this file, so it has to stay as it is.`] : []),
];

/** One disk file of a VM's. */
export interface DiskFileRef {
  vmUuid: string;
  filename: string;
}

const fileUrl = ({ vmUuid, filename }: DiskFileRef): string => `/api/vms/${encodeURIComponent(vmUuid)}/disk-files/${encodeURIComponent(filename)}`;

/** Whatever shows a VM's disks, after one of them changed. */
function useInvalidateDisks() {
  const qc = useQueryClient();
  return (vmUuid: string) => {
    qc.invalidateQueries({ queryKey: ['vm-disks'] });
    qc.invalidateQueries({ queryKey: ['storage-dirs'] });
    qc.invalidateQueries({ queryKey: VM_KEYS.vm(vmUuid) });
  };
}

/** The disks a deleted VM left. `forget` also drops the record of those that can't be reached. */
export function useDeleteOrphanedVmDisk() {
  const invalidate = useInvalidateDisks();
  return useMutation({
    mutationFn: async ({ vmUuid, forget }: { vmUuid: string; forget?: boolean }) => {
      await api.delete(`/api/vms/disks/${encodeURIComponent(vmUuid)}`, { params: { forget } });
    },
    onSuccess: (_data, { vmUuid }) => invalidate(vmUuid),
  });
}

/** Gives a VM a disk back that was detached and kept. */
export function useAttachDiskFile() {
  const invalidate = useInvalidateDisks();
  return useMutation({
    mutationFn: async (file: DiskFileRef) => (await api.post<{ target: string }>(`${fileUrl(file)}/attach`)).data,
    onSuccess: (_data, { vmUuid }) => invalidate(vmUuid),
  });
}

/** Deletes a file its VM doesn't use any more. `forget` also drops the record of one that can't be reached. */
export function useDeleteDiskFile() {
  const invalidate = useInvalidateDisks();
  return useMutation({
    mutationFn: async ({ forget, ...file }: DiskFileRef & { forget?: boolean }) => {
      await api.delete(fileUrl(file), { params: { forget } });
    },
    onSuccess: (_data, { vmUuid }) => invalidate(vmUuid),
  });
}

// Triggers a browser download of a VM's qcow2 disk. The flow is:
// 1) POST to mint a 60-second signed ticket. A disk made from a template is
//    first copied whole on the server, which takes as long as that takes.
// 2) Click an anchor pointing at /api/downloads/disk?t=<ticket>
// The ticket carries auth in the URL so the browser can stream the file
// straight to disk — buffering multi-GB qcow2s into a Blob would blow up.
// It says what is happening itself: until step 2 the browser shows nothing.
export function useDownloadVmDisk() {
  const { mutateAsync, isPending } = useMutation({
    mutationFn: async (file: DiskFileRef) => {
      const { data } = await api.post<{ url: string }>(`${fileUrl(file)}/download-ticket`);
      const a = document.createElement('a');
      a.href = data.url;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
  });
  const download = (file: DiskFileRef) => {
    toast.promise(mutateAsync(file), {
      loading: `Preparing ${file.filename}. A disk made from a template is copied whole first, so it can take a while…`,
      success: 'Download started',
      error: failureToast('Download failed'),
    });
  };
  return { download, isPending };
}

export function useMoveVmDisk() {
  const invalidate = useInvalidateDisks();
  return useMutation({
    mutationFn: async ({ storageDirId, ...file }: DiskFileRef & { storageDirId: string }) => {
      await api.post(`${fileUrl(file)}/move`, { storageDirId });
    },
    onSuccess: (_data, { vmUuid }) => invalidate(vmUuid),
  });
}
