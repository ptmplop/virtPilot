import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { UnknownDisksNote } from '@/components/UnknownDisksNote';
import { useDeleteTemplate } from '@/hooks/useTemplates';
import { apiErrorMessage, canGoAnyway } from '@/lib/api';
import type { Template } from '@/types';

export function DeleteTemplateDialog({ template, onClose }: { template: Template | null; onClose: () => void }) {
  const { mutateAsync: remove, isPending } = useDeleteTemplate();
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => { if (!template) setReason(null); }, [template]);

  const run = async () => {
    if (!template) return;
    try {
      await remove({ ...template, anyway: reason !== null });
      toast.success('Template deleted');
      onClose();
    } catch (err) {
      const why = apiErrorMessage(err, 'Failed to delete the template');
      if (canGoAnyway(err)) setReason(why);
      else toast.error(why, { duration: 12_000 });
    }
  };

  return (
    <Dialog
      open={template !== null}
      onClose={onClose}
      title="Delete template"
      description={template ? `Remove ${template.filename} from "${template.storageDirName}"?` : undefined}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>Cancel</Button>
          <Button variant="danger" size="sm" disabled={isPending} onClick={run}>
            {isPending ? 'Deleting…' : reason ? 'Delete anyway' : 'Delete'}
          </Button>
        </>
      }
    >
      {reason ? <UnknownDisksNote reason={reason} /> : (
        <p className="text-sm text-foreground">
          This cannot be undone. A template that VMs were made from can't be deleted before they are: their disks go
          on reading from it.
        </p>
      )}
    </Dialog>
  );
}
