import { Callout } from '@/components/ui/Callout';

/**
 * In the dialog of a delete or a move that nothing stands in the way of but disks of VMs this host
 * doesn't know. `reason` is what the server said; the button beside this does it all the same.
 */
export function UnknownDisksNote({ reason }: { reason: string }) {
  return (
    <div className="space-y-3">
      <Callout tone="warn">{reason}</Callout>
      <p className="text-[13.5px] text-foreground">
        Go ahead if this is about another host's VMs, and that host has the template on a disk of its own. Don't if it
        reads this very file, from storage both hosts use, or if an earlier installation of this host left the disks
        there and you still need them.
      </p>
    </div>
  );
}
