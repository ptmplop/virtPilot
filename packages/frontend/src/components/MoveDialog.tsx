import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Dialog } from '@/components/ui/Dialog';
import { Callout } from '@/components/ui/Callout';
import { Button } from '@/components/ui/Button';
import { StorageDirSelect } from '@/components/StorageDirSelect';
import { UnknownDisksNote } from '@/components/UnknownDisksNote';
import { apiErrorMessage, canGoAnyway } from '@/lib/api';
import type { StorageDirPurpose } from '@/types';

interface Props {
  open: boolean;
  onClose: () => void;
  // What is being moved (used for the title and the picker's purpose filter).
  itemLabel: string;       // e.g. "ubuntu-24.04.qcow2"
  purpose: StorageDirPurpose;
  // Storage dir the item lives in today — excluded from the dropdown options
  // so the operator can never "move" the file to where it already lives.
  currentStorageDirId: string;
  // Shown above the picker: what the move means for whatever uses the file.
  notes?: React.ReactNode;
  // Throws on failure, and the dialog says why. `anyway` comes after a refusal
  // that left it to the operator, which only a template's move ever gets.
  onMove: (targetStorageDirId: string, anyway: boolean) => Promise<void>;
  busy?: boolean;
}

export function MoveDialog({ open, onClose, itemLabel, purpose, currentStorageDirId, notes, onMove, busy }: Props) {
  const [targetId, setTargetId] = useState('');
  const [reason, setReason] = useState<string | null>(null);

  // Reset each time the dialog reopens — otherwise a stale target or refusal
  // from the last move sticks around.
  useEffect(() => {
    if (open) return;
    setTargetId('');
    setReason(null);
  }, [open]);

  const submit = async () => {
    if (!targetId) { toast.error('Pick a destination'); return; }
    if (targetId === currentStorageDirId) { toast.error('Pick a different storage directory'); return; }
    try {
      await onMove(targetId, reason !== null);
      toast.success(`${itemLabel} moved`);
      onClose();
    } catch (err) {
      const why = apiErrorMessage(err, 'Move failed');
      if (canGoAnyway(err)) setReason(why);
      else toast.error(why, { duration: 12_000 });
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Move ${itemLabel}`}
      description="The file moves to the storage directory you choose. Between two volumes it is copied, which takes a while for a big one."
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" size="sm" onClick={submit} disabled={busy || !targetId || targetId === currentStorageDirId}>
            {busy ? 'Moving…' : reason ? 'Move anyway' : 'Move'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {reason ? <UnknownDisksNote reason={reason} /> : notes && <Callout>{notes}</Callout>}
        <StorageDirSelect
          purpose={purpose}
          value={targetId}
          onChange={setTargetId}
          label="Destination"
          excludeId={currentStorageDirId}
        />
      </div>
    </Dialog>
  );
}
