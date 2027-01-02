import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { StorageAwayNote } from '@/components/StorageAwayNote';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { useDeleteVm } from '@/hooks/useVms';
import { apiErrorMessage, isStorageAway } from '@/lib/api';
import { UNTIL_CLOSED } from '@/lib/toasts';

// Deleting a VM always asks the same question, from the list or from the VM's own page:
// undefine it, and keep or delete its disk images.
export function DeleteVmDialog({
  open, vmUuid, vmName, onClose, onDeleted,
}: {
  open: boolean;
  vmUuid: string;
  vmName: string;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const deleteVm = useDeleteVm();
  const isPending = deleteVm.isPending;
  // What was asked for when the server said that the storage is away, and its words for that.
  const [away, setAway] = useState<{ reason: string; deleteStorage: boolean } | null>(null);
  useEffect(() => { if (!open) setAway(null); }, [open]);

  const run = async (deleteStorage: boolean, forget = false) => {
    try {
      const { warning } = await deleteVm.mutateAsync({ uuid: vmUuid, deleteStorage, ...(forget ? { forget } : {}) });
      if (warning) toast.warning(warning, UNTIL_CLOSED);
      else toast.success(`${vmName} deleted`);
      onClose();
      onDeleted?.();
    } catch (err) {
      const reason = apiErrorMessage(err, 'Failed to delete VM');
      if (isStorageAway(err)) setAway({ reason, deleteStorage });
      else toast.error(reason, { duration: 10_000 });
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Delete virtual machine"
      description={`Undefines ${vmName} in libvirt. Deleting its disk images too is optional.`}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          {away ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => run(away.deleteStorage)} disabled={isPending}>
                Try again
              </Button>
              <Button variant="danger" size="sm" onClick={() => run(true, true)} disabled={isPending}>
                {isPending ? 'Deleting…' : 'Delete anyway'}
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" size="sm" onClick={() => run(false)} disabled={isPending}>
                Delete (keep storage)
              </Button>
              <Button variant="danger" size="sm" onClick={() => run(true)} disabled={isPending}>
                {isPending ? 'Deleting…' : 'Delete + storage'}
              </Button>
            </>
          )}
        </>
      }
    >
      {away ? <StorageAwayNote reason={away.reason} what="the VM" /> : (
        <p className="text-[13.5px] text-foreground">
          The VM will be stopped and removed. Choose whether to also delete its disk images. Disks that are kept are
          listed on the Storage page. Its backups stay on the Backups page until they expire.
        </p>
      )}
    </Dialog>
  );
}
