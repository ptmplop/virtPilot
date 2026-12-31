import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { StorageAwayNote } from '@/components/StorageAwayNote';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { useDeleteDiskFile, useDeleteOrphanedVmDisk } from '@/hooks/useVmDisks';
import { apiErrorMessage, isStorageAway } from '@/lib/api';

/** One disk file that its VM doesn't use any more, or with no `filename` everything a deleted VM left. */
export interface DiskFilesToDelete {
  vmUuid: string;
  vmName: string;
  filename?: string;
}

export function DeleteDiskFilesDialog({ files, onClose }: { files: DiskFilesToDelete | null; onClose: () => void }) {
  const deleteFile = useDeleteDiskFile();
  const deleteFolder = useDeleteOrphanedVmDisk();
  const isPending = deleteFile.isPending || deleteFolder.isPending;
  const [away, setAway] = useState<string | null>(null);
  useEffect(() => { if (!files) setAway(null); }, [files]);

  const run = async (forget = false) => {
    if (!files) return;
    const { vmUuid, vmName, filename } = files;
    const how = forget ? { forget } : {};
    try {
      if (filename) await deleteFile.mutateAsync({ vmUuid, filename, ...how });
      else await deleteFolder.mutateAsync({ vmUuid, ...how });
      toast.success(filename ? `${filename} deleted` : `${vmName} folder deleted`);
      onClose();
    } catch (err) {
      const reason = apiErrorMessage(err, filename ? 'Failed to delete the disk' : 'Failed to delete the folder');
      if (isStorageAway(err)) setAway(reason);
      else toast.error(reason, { duration: 10_000 });
    }
  };

  return (
    <Dialog
      open={files !== null}
      onClose={onClose}
      title={files?.filename ? 'Delete disk file' : 'Delete orphaned VM folder'}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={isPending}>Cancel</Button>
          {away && <Button variant="secondary" size="sm" onClick={() => run()} disabled={isPending}>Try again</Button>}
          <Button variant="danger" size="sm" onClick={() => run(away !== null)} disabled={isPending}>
            {isPending ? 'Deleting…' : away ? 'Delete anyway' : 'Delete'}
          </Button>
        </>
      }
    >
      {away ? <StorageAwayNote reason={away} what="it" /> : (
        <p className="text-[13.5px] text-foreground">
          {files?.filename ? (
            <>
              Permanently delete <span className="font-mono">{files.filename}</span>, a disk {files.vmName} no longer
              uses? This cannot be undone.
            </>
          ) : (
            <>
              Permanently delete the <span className="font-mono">{files?.vmName}</span> folder and all of its contents
              (qcow2 disks, cloud-init seed.iso, leftover scaffolding)? This cannot be undone.
            </>
          )}
        </p>
      )}
    </Dialog>
  );
}
