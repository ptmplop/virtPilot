import { Callout } from '@/components/ui/Callout';

/**
 * In the dialog of a delete that the server refused, as it can't reach or write to the storage the
 * files are on. `reason` is what it said; the button beside this forgets the files instead.
 */
export function StorageAwayNote({ reason, what }: { reason: string; what: string }) {
  return (
    <div className="space-y-3">
      <Callout tone="warn">{reason}</Callout>
      <p className="text-[13.5px] text-foreground">
        Put that right and try again, or delete {what} anyway. The files that can't be deleted then stay on that
        storage, and VirtPilot forgets them: they are not listed again when it is back.
      </p>
    </div>
  );
}
