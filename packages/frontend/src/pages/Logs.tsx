import { useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  Network,
  RefreshCw,
  Server,
  Settings,
  Shield,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { Layout } from '@/components/layout/Layout';
import { formatDuration } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { LoadFailed } from '@/components/ui/LoadFailed';
import { SearchInput } from '@/components/ui/SearchInput';
import { Skeleton } from '@/components/ui/Skeleton';
import { apiErrorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useLogs, useClearLogs } from '@/hooks/useLogs';
import type { LogEntry } from '@/types';

// ─── Display metadata ─────────────────────────────────────────────────────────

// One for each of the backend's LOG_TYPES (services/logService.ts), whose test looks for them here.
const LOG_TYPE_LABELS: Record<string, string> = {
  'vm.create': 'Create VM',
  'vm.clone': 'Clone VM',
  'vm.rename': 'Rename VM',
  'vm.delete': 'Delete VM',
  'vm.start': 'Start VM',
  'vm.stop': 'Stop VM',
  'vm.stop.force': 'Force off VM',
  'vm.reboot': 'Reboot VM',
  'vm.reboot.force': 'Hard reset VM',
  'vm.autostart.set': 'Set autostart',
  'vm.autostart.late': 'Start with host',
  'vm.resources.update': 'Change resources',
  'vm.disk.attach': 'Attach disk',
  'vm.disk.detach': 'Detach disk',
  'vm.disk.resize': 'Resize disk',
  'vm.disk.move': 'Move disk',
  'vm.disk.download': 'Download disk',
  'vm.disk.delete': 'Delete disk file',
  'vm.disk.orphan.delete': 'Delete orphaned disk',
  'vm.cdrom.attach': 'Attach ISO',
  'vm.cdrom.detach': 'Eject ISO',
  'vm.nic.attach': 'Attach NIC',
  'vm.nic.detach': 'Detach NIC',
  'vm.nic.bandwidth': 'Set NIC rate limit',
  'vm.nic.lock-ip': 'Lock IP',
  'vm.nic.unlock-ip': 'Unlock IP',
  'vm.device.attach': 'Attach device',
  'vm.device.detach': 'Detach device',
  'vm.device.keep': 'Keep device for VMs',
  'vm.snapshot.create': 'Create snapshot',
  'vm.snapshot.delete': 'Delete snapshot',
  'vm.snapshot.revert': 'Revert snapshot',
  'vm.snapshot.export': 'Export snapshot',
  'vm.firewall.apply': 'Apply firewall',
  'vm.firewall.extend': 'Extend firewall',
  'vm.firewall.sync': 'Firewall follows VM',
  'vm.firewall.restore': 'Firewall restored',
  'vm.boot-order.set': 'Set boot order',
  'vm.boot-once': 'Boot once',
  'backup.create': 'Back up VM',
  'backup.verify': 'Verify backup',
  'backup.restore': 'Restore backup',
  'backup.restore.new': 'Restore to new VM',
  'backup.delete': 'Delete backup',
  'backup.sweep': 'Prune backups',
  'backup.schedule.set': 'Set backup schedule',
  'backup.schedule.delete': 'Delete schedule',
  'network.create': 'Create network',
  'network.delete': 'Delete network',
  'network.vxlan.peers': 'Set remote hosts',
  'network.port-forward.create': 'Create port forward',
  'network.port-forward.update': 'Change port forward',
  'network.port-forward.delete': 'Delete port forward',
  'template.upload': 'Upload template',
  'template.download': 'Download template',
  'template.move': 'Move template',
  'template.rename': 'Rename template',
  'template.delete': 'Delete template',
  'iso.upload': 'Upload ISO',
  'iso.download': 'Download ISO',
  'iso.move': 'Move ISO',
  'iso.rename': 'Rename ISO',
  'iso.delete': 'Delete ISO',
  'storage.create': 'Add storage',
  'storage.update': 'Change storage',
  'storage.delete': 'Remove storage',
  'host.device.keep': 'Keep device for VMs',
  'host.device.release': 'Give device back',
  'host.device.vfs': 'Set virtual functions',
  'ssh-key.create': 'Add SSH key',
  'ssh-key.delete': 'Delete SSH key',
  'settings.update': 'Change settings',
  'settings.2fa.on': 'Switch on 2FA',
  'settings.2fa.off': 'Switch off 2FA',
  'system.apt.upgrade': 'System upgrade (apt)',
  'system.virtpilot.upgrade': 'Upgrade VirtPilot',
};

function typeLabel(type: string): string {
  return LOG_TYPE_LABELS[type] ?? type;
}

function TypeIcon({ type, className }: { type: string; className?: string }) {
  const cls = cn('h-3.5 w-3.5 shrink-0', className);
  if (type.startsWith('vm.snapshot')) return <HardDrive className={cls} />;
  if (type.startsWith('vm.disk') || type.startsWith('vm.cdrom')) return <HardDrive className={cls} />;
  if (type.startsWith('vm.nic')) return <Network className={cls} />;
  if (type.startsWith('vm.firewall')) return <Shield className={cls} />;
  if (type.startsWith('vm.')) return <Server className={cls} />;
  if (type.startsWith('backup.')) return <Archive className={cls} />;
  if (type.startsWith('network.')) return <Network className={cls} />;
  if (/^(template|iso|storage)\./.test(type)) return <HardDrive className={cls} />;
  if (type.startsWith('host.')) return <Cpu className={cls} />;
  if (/^(settings|ssh-key)\./.test(type)) return <Settings className={cls} />;
  return <Terminal className={cls} />;
}

// ─── Filter categories shown in the type filter ──────────────────────────────────

const TYPE_GROUPS: ReadonlyArray<{ label: string; prefixes: readonly string[] }> = [
  { label: 'VMs', prefixes: ['vm.'] },
  { label: 'Backups', prefixes: ['backup.'] },
  { label: 'Networks', prefixes: ['network.'] },
  { label: 'Storage', prefixes: ['template.', 'iso.', 'storage.'] },
  { label: 'System', prefixes: ['system.', 'host.', 'settings.', 'ssh-key.'] },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  // Dense on purpose (no year, with seconds), but in the app's day-month order.
  return d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

// ─── Row component ────────────────────────────────────────────────────────────

function LogRow({ entry }: { entry: LogEntry }) {
  const [expanded, setExpanded] = useState(false);
  const hasOutput = !!entry.output;

  return (
    <div className="border-b border-border last:border-0">
      <button
        type="button"
        onClick={() => hasOutput && setExpanded((v) => !v)}
        aria-expanded={hasOutput ? expanded : undefined}
        className={cn(
          'flex w-full items-center gap-3 px-5 py-3.5 text-left transition-colors',
          hasOutput ? 'cursor-pointer hover:bg-surface/70' : 'cursor-default'
        )}
      >
        {/* Expand chevron */}
        <span className="w-3.5 shrink-0 text-muted-foreground">
          {hasOutput ? (
            expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />
          ) : null}
        </span>

        {/* Status icon: a success is quiet, so a failure is the one thing in colour */}
        {entry.status === 'success' ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="Succeeded" />
        ) : (
          <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-label="Failed" />
        )}

        {/* Type + icon */}
        <span className="flex w-44 shrink-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
          <TypeIcon type={entry.type} className="text-muted-foreground" />
          {typeLabel(entry.type)}
        </span>

        {/* Subject */}
        <span className="w-40 shrink-0 truncate font-mono text-[12px] text-muted-foreground">
          {entry.subject}
        </span>

        {/* Output preview */}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
          {entry.output ? entry.output.split('\n')[0] : ''}
        </span>

        {/* Duration — a fixed column, so the output's edge doesn't move from row to row */}
        <span className="w-16 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">
          {entry.durationMs != null && formatDuration(entry.durationMs)}
        </span>

        {/* Timestamp */}
        <span className="w-36 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">
          {formatTimestamp(entry.timestamp)}
        </span>
      </button>

      {expanded && entry.output && (
        <div className="border-t border-border bg-surface px-5 py-3">
          <pre className="whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-foreground">
            {entry.output}
          </pre>
        </div>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function LogsPage() {
  const { data: logs, isLoading, error, refetch, isFetching } = useLogs();
  const clearLogs = useClearLogs();

  const [search, setSearch] = useState('');
  const [group, setGroup] = useState<(typeof TYPE_GROUPS)[number] | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'success' | 'error'>('all');
  const [clearOpen, setClearOpen] = useState(false);

  const filtered = (logs ?? []).filter((e) => {
    if (group && !group.prefixes.some((prefix) => e.type.startsWith(prefix))) return false;
    if (statusFilter !== 'all' && e.status !== statusFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      return (
        e.subject.toLowerCase().includes(q) ||
        e.type.toLowerCase().includes(q) ||
        (e.output?.toLowerCase().includes(q) ?? false) ||
        typeLabel(e.type).toLowerCase().includes(q)
      );
    }
    return true;
  });

  function handleClear() {
    clearLogs.mutate(undefined, {
      onSuccess: () => { toast.success('Logs cleared'); setClearOpen(false); },
      onError: (err) => toast.error(apiErrorMessage(err, 'Failed to clear logs')),
    });
  }

  const actions = (
    <div className="flex items-center gap-2">
      <Button
        variant="ghost"
        onClick={() => void refetch()}
        disabled={isFetching}
      >
        <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
        Refresh
      </Button>
      <Button
        variant="secondary"
        onClick={() => setClearOpen(true)}
        disabled={clearLogs.isPending || !logs?.length}
      >
        <Trash2 className="h-3.5 w-3.5" />
        Clear logs
      </Button>
    </div>
  );

  return (
    <Layout
      title="Logs"
      subtitle="A record of what was changed in VirtPilot, and how it went."
      actions={actions}
    >
      {/* Filters */}
      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        <SearchInput
          className="sm:max-w-[16rem]"
          value={search}
          onChange={setSearch}
          placeholder="Type, subject or output…"
          label="Search logs"
        />

        {/* All of them in view on a phone too. */}
        <div className="segmented max-sm:[&>button]:px-1.5" role="group" aria-label="Filter by type">
          <button type="button" aria-pressed={group === null} onClick={() => setGroup(null)}>
            All
          </button>
          {TYPE_GROUPS.map((g) => (
            <button
              type="button"
              key={g.label}
              aria-pressed={group === g}
              onClick={() => setGroup(group === g ? null : g)}
            >
              {g.label}
            </button>
          ))}
        </div>

        <div className="segmented" role="group" aria-label="Filter by outcome">
          {(['all', 'success', 'error'] as const).map((s) => (
            <button
              type="button"
              key={s}
              aria-pressed={statusFilter === s}
              onClick={() => setStatusFilter(s)}
              className={cn(
                statusFilter === s && s === 'error' && '!text-red-700 dark:!text-red-300',
              )}
            >
              {s === 'all' ? 'Any outcome' : s === 'success' ? 'Succeeded' : 'Failed'}
            </button>
          ))}
        </div>

        {logs && (
          <span className="ml-auto text-[12.5px] tabular-nums text-muted-foreground">
            {filtered.length} of {logs.length} entries
          </span>
        )}
      </div>

      {/* Table */}
      <div className="panel overflow-hidden">
        {/* Header */}
        <div className="table-head flex items-center gap-3 px-5 py-2.5">
          <span className="w-3.5 shrink-0" />
          <span className="w-4 shrink-0" />
          <span className="w-44 shrink-0">Action</span>
          <span className="w-40 shrink-0">Subject</span>
          <span className="flex-1">Output</span>
          <span className="w-16 shrink-0 text-right">Duration</span>
          <span className="w-36 shrink-0 text-right">Timestamp</span>
        </div>

        {isLoading ? (
          <div className="space-y-px p-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-10 rounded-lg" />
            ))}
          </div>
        ) : !logs ? (
          <LoadFailed what="logs" error={error} onRetry={refetch} />
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-center">
            <Terminal className="mb-3 h-5 w-5 text-muted-foreground" />
            <p className="text-sm font-semibold text-foreground">
              {logs.length === 0 ? 'No logs yet' : 'No entries match the filters'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {logs.length === 0 ? 'Actions will appear here as they run.' : 'Try adjusting or clearing the current filters.'}
            </p>
          </div>
        ) : (
          <div>
            {filtered.map((entry) => (
              <LogRow key={entry.id} entry={entry} />
            ))}
          </div>
        )}
      </div>

      <Dialog
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="Clear all logs"
        description="Every entry is deleted, including failures you may still need. This cannot be undone."
        size="sm"
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setClearOpen(false)} disabled={clearLogs.isPending}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" onClick={handleClear} disabled={clearLogs.isPending}>
              {clearLogs.isPending ? 'Clearing…' : 'Clear logs'}
            </Button>
          </>
        }
      >
        <p className="text-[13.5px] text-foreground">
          {logs?.length ?? 0} {logs?.length === 1 ? 'entry' : 'entries'} will be removed.
        </p>
      </Dialog>
    </Layout>
  );
}
