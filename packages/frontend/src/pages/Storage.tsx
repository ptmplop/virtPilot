import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { HardDrive, Download, Trash2, Plus, Pencil, FolderOpen, FolderInput } from 'lucide-react';
import { toast } from 'sonner';
import { Layout } from '@/components/layout/Layout';
import { figure, formatBytes, formatDisk } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { LoadFailed } from '@/components/ui/LoadFailed';
import { ProblemRow } from '@/components/ui/ProblemRow';
import { RowAction } from '@/components/ui/RowAction';
import { Skeleton } from '@/components/ui/Skeleton';
import { Tooltip } from '@/components/ui/Tooltip';
import { DeleteDiskFilesDialog, type DiskFilesToDelete } from '@/components/DeleteDiskFilesDialog';
import { StorageDirDialog } from '@/components/StorageDirDialog';
import { apiErrorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { sourceKey } from '@/lib/sourceFile';
import { useTemplates, useTemplatesUnavailable } from '@/hooks/useTemplates';
import { useIsos, useIsosUnavailable } from '@/hooks/useIsos';
import { notesOnDiskFile, useVmDisks, useDownloadVmDisk, useMoveVmDisk } from '@/hooks/useVmDisks';
import { useStorageDirs, useDeleteStorageDir, useUpdateStorageDir } from '@/hooks/useStorageDirs';
import { MoveDialog } from '@/components/MoveDialog';
import { SectionHeading } from '@/components/ui/SectionHeading';
import { Panel, Stat, StatStrip } from '@/components/ui/Panel';
import { WarnGlyph } from '@/components/ui/Badge';
import type { StorageDir, StorageDirPurpose, StorageDirWithUsage, VmDiskFile } from '@/types';

// What a directory holds, one purpose per line in the page's own order (templates, ISOs,
// VM disks), each marked when the directory is that purpose's default. A default is a
// setting, not a state: a muted "(default)", like a field label's parenthetical. One
// column, not a "Default for" beside it that mostly repeated this one and pushed the row
// actions out of the panel at 1024.
const PURPOSE_ORDER: StorageDirPurpose[] = ['templates', 'isos', 'vmDisks'];
const PURPOSE_LABEL: Record<StorageDirPurpose, string> = { templates: 'Templates', isos: 'ISOs', vmDisks: 'VM disks' };

// A path wraps after a slash, never inside a folder name: left to the browser,
// /var/lib/vp-rig broke at its hyphen. Copying it still gives the plain path.
function PathText({ path }: { path: string }) {
  return (
    <>
      {path.split('/').map((segment, i) => (
        <Fragment key={i}>
          {i > 0 && <>/<wbr /></>}
          <span className="whitespace-nowrap">{segment}</span>
        </Fragment>
      ))}
    </>
  );
}

function HoldsList({ dir }: { dir: StorageDir }) {
  const isDefault: Record<StorageDirPurpose, boolean> = {
    templates: dir.isDefaultTemplates,
    isos: dir.isDefaultIsos,
    vmDisks: dir.isDefaultVmDisks,
  };
  const held = PURPOSE_ORDER.filter((p) => dir.purposes.includes(p));
  if (held.length === 0) return <span className="text-[12.5px] text-muted-foreground">None</span>;
  return (
    <ul className="space-y-0.5 text-[12.5px] leading-5 text-foreground">
      {held.map((p) => (
        <li key={p} className="whitespace-nowrap">
          {PURPOSE_LABEL[p]}
          {isDefault[p] && <span className="text-muted-foreground"> (default)</span>}
        </li>
      ))}
    </ul>
  );
}

// The three file tables (templates, ISOs, VM disks) are stacked, so they share one
// column grid instead of each sizing itself to its own contents: the name keeps the same
// share in all three, and templates and ISOs line up column for column (VM disks gives
// its row actions the last column). The file name is the column that gives (it
// truncates, with the full name in its title); at 1024 with the sidebar open it still
// fits a VM's disk.qcow2. Below its minimum width the table scrolls inside its panel
// rather than squeezing or clipping.
const FILE_TABLE = 'w-full min-w-[640px] table-fixed text-sm';
function FileCols({ actions = false }: { actions?: boolean }) {
  return (
    <colgroup>
      <col className="w-[30%]" />
      <col />
      <col className="w-28" />
      <col className="w-[7.5rem]" />
      <col className={actions ? 'w-[136px]' : 'w-5'} />
    </colgroup>
  );
}

// In a word here, and in full in a row of its own underneath.
const AWAY_LABEL: Partial<Record<StorageDirWithUsage['usage']['state'], string>> = {
  'not-mounted': 'Not mounted',
  'not-answering': 'Not answering',
  failed: 'Disk error',
  missing: 'Missing',
};

function UsageBar({ dir }: { dir: StorageDirWithUsage }) {
  const { usage } = dir;
  if (!usage.healthy) {
    return (
      <span className="whitespace-nowrap text-[12.5px] font-medium text-amber-700 dark:text-amber-300">
        {AWAY_LABEL[usage.state] ?? 'Unavailable'}
      </span>
    );
  }
  // Some shares and FUSE file systems give no figures.
  if (!usage.totalBytes) {
    return (
      <div className="min-w-[160px] text-[12px] text-muted-foreground">
        <p>Doesn't say how full it is</p>
        <p className="mt-1.5">VirtPilot files: {formatBytes(usage.usedByVirtpilotBytes)}</p>
      </div>
    );
  }
  const usedPct = Math.min(100, Math.round(((usage.totalBytes - usage.freeBytes) / usage.totalBytes) * 100));
  return (
    <div className="min-w-[160px]">
      <div className="flex items-baseline justify-between gap-3 text-[12px] tabular-nums text-muted-foreground">
        <span><span className="font-semibold text-foreground">{formatBytes(usage.totalBytes - usage.freeBytes)}</span> used</span>
        <span>{formatBytes(usage.totalBytes)}</span>
      </div>
      <div className="mt-1.5 h-[5px] overflow-hidden rounded-[2px] bg-gauge-track">
        <div
          className={cn('h-full transition-[width] duration-500', usedPct >= 90 ? 'bg-destructive' : 'bg-[#4F7CAC] dark:bg-[#86AEDA]')}
          style={{ width: `${usedPct}%` }}
        />
      </div>
      <p className="mt-1.5 text-[12px] text-muted-foreground">
        VirtPilot files: {formatBytes(usage.usedByVirtpilotBytes)}
      </p>
    </div>
  );
}

// A disk has to be at rest to be moved or downloaded: a copy of one that is being written to is
// no good. One that no VM uses can go: with its VM gone, along with everything else that VM left.
function DiskActions({ disk, downloading, onMove, onDownload, onDelete }: {
  disk: VmDiskFile;
  downloading: boolean;
  onMove: () => void;
  onDownload: () => void;
  onDelete: () => void;
}) {
  const atRest = !disk.vmExists || disk.vmStatus === 'stopped';
  const blocked = (doing: string) => (!atRest ? `Stop the VM before ${doing} its disk`
    : disk.problem ? 'Its storage has to be there first'
    : disk.usedBy && 'Another VM uses it');
  return (
    <div className="inline-flex items-center gap-1">
      <RowAction label="Move" tooltip={blocked('moving') ?? 'Move to another storage directory'} disabled={!!blocked('moving')} onClick={onMove}>
        <FolderInput size={13} />
      </RowAction>
      <RowAction label="Download" tooltip={blocked('downloading') ?? 'Download disk image'} disabled={!!blocked('downloading') || downloading} onClick={onDownload}>
        <Download size={13} />
      </RowAction>
      {!disk.attached && (
        <RowAction label="Delete" tooltip={disk.usedBy ? 'Another VM uses it' : disk.vmExists ? 'Delete the file' : 'Delete orphaned VM folder'} danger disabled={!!disk.usedBy} onClick={onDelete}>
          <Trash2 size={13} />
        </RowAction>
      )}
    </div>
  );
}

export function StoragePage() {
  const templatesQuery = useTemplates();
  const isosQuery = useIsos();
  const templates = templatesQuery.data;
  const isos = isosQuery.data;
  const templatesUnavailable = useTemplatesUnavailable();
  const isosUnavailable = useIsosUnavailable();
  const { data: vmDisks, isLoading: vmDisksLoading, isError: vmDisksError, error: vmDisksFailure } = useVmDisks();
  const { data: storageDirs, isLoading: dirsLoading, error: dirsError, refetch: refetchDirs } = useStorageDirs();
  const downloadDisk = useDownloadVmDisk();
  const moveVmDisk = useMoveVmDisk();
  const deleteStorageDir = useDeleteStorageDir();
  const updateStorageDir = useUpdateStorageDir();
  const [deleteTarget, setDeleteTarget] = useState<DiskFilesToDelete | null>(null);
  const [dirDialogOpen, setDirDialogOpen] = useState(false);
  const [editingDir, setEditingDir] = useState<StorageDir | undefined>(undefined);
  const [confirmDeleteDir, setConfirmDeleteDir] = useState<StorageDir | null>(null);
  const [withoutMountDir, setWithoutMountDir] = useState<StorageDir | null>(null);
  const [moveDiskTarget, setMoveDiskTarget] = useState<VmDiskFile | null>(null);

  // A total is only of what can be read right now, and says so when that isn't everything.
  const totalOf = (files: { sizeGb: number | null }[] | undefined, what: string, allInReach: boolean) =>
    files && `${formatDisk(files.reduce((sum, file) => sum + (file.sizeGb ?? 0), 0))} ${what}${allInReach ? '' : ', some out of reach'}`;
  const disks = { data: vmDisksError ? undefined : vmDisks, isLoading: vmDisksLoading };

  // Nothing at all, and all of them have said so.
  const nothingYet = templates?.length === 0 && isos?.length === 0 && disks.data?.length === 0;

  // What stays behind in a directory that is taken off the list, as "2 templates and 1 ISO".
  const leftIn = (dir: StorageDir) => ([[templates, 'template'], [isos, 'ISO']] as const).flatMap(([files, one]) => {
    const count = files?.filter((file) => file.storageDirId === dir.id).length ?? 0;
    return count === 0 ? [] : [`${count} ${one}${count === 1 ? '' : 's'}`];
  }).join(' and ');
  const leftBehind = confirmDeleteDir ? leftIn(confirmDeleteDir) : '';

  const openAdd = () => { setEditingDir(undefined); setDirDialogOpen(true); };
  const openEdit = (dir: StorageDir) => { setEditingDir(dir); setDirDialogOpen(true); };

  return (
    <Layout title="Storage" subtitle="Where templates, ISOs and VM disks are stored, and the space they use.">
      {/* Summary */}
      <StatStrip className="mb-8">
        <Stat
          label="Templates"
          value={figure(templatesQuery, (files) => files.length)}
          sub={totalOf(templates, 'total', templatesUnavailable.length === 0)}
        />
        <Stat
          label="ISOs"
          value={figure(isosQuery, (files) => files.length)}
          sub={totalOf(isos, 'total', isosUnavailable.length === 0)}
        />
        <Stat
          label="VM disks"
          value={figure(disks, (files) => files.length)}
          sub={totalOf(disks.data, 'on disk', !disks.data?.some((d) => d.sizeGb === null))}
        />
      </StatStrip>

      {/* Storage Directories */}
      <section className="mb-7">
        <div className="mb-3.5">
          <SectionHeading label="Storage directories">
            <Button variant="secondary" size="sm" onClick={openAdd}>
              <Plus size={14} /> Add directory
            </Button>
          </SectionHeading>
        </div>
        <Panel className="overflow-x-auto">
          {!storageDirs ? (
            dirsLoading ? <div className="p-3"><Skeleton className="h-11 rounded-md" /></div>
              : <LoadFailed compact what="storage directories" error={dirsError} onRetry={refetchDirs} />
          ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="table-head">
                <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Name</th>
                <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Path</th>
                <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Holds</th>
                <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Usage</th>
                <th className="px-5 py-2.5 text-right text-[12px] font-medium text-muted-foreground" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {storageDirs.map((dir) => (
                <Fragment key={dir.id}>
                  <tr className="transition-colors hover:bg-surface/70">
                    <td className="px-5 py-3 align-top">
                      <div className="flex items-center gap-2">
                        <FolderOpen size={13} className="text-muted-foreground" />
                        <span className="text-sm font-medium text-foreground">{dir.name}</span>
                      </div>
                    </td>
                    <td className="px-5 py-3 align-top font-mono text-xs text-muted-foreground"><PathText path={dir.path} /></td>
                    <td className="px-5 py-3 align-top"><HoldsList dir={dir} /></td>
                    <td className="px-5 py-3 align-top"><UsageBar dir={dir} /></td>
                    <td className="py-3 pl-2 pr-5 align-top text-right">
                      <div className="inline-flex items-center gap-1">
                        <RowAction label="Edit" onClick={() => openEdit(dir)}><Pencil size={13} /></RowAction>
                        <RowAction label="Remove" danger onClick={() => setConfirmDeleteDir(dir)}><Trash2 size={13} /></RowAction>
                      </div>
                    </td>
                  </tr>
                  <ProblemRow columns={5} problems={[...(dir.usage.error ? [dir.usage.error] : []), ...dir.usage.warnings]}>
                    {dir.usage.state === 'not-mounted' && (
                      <button
                        type="button"
                        onClick={() => setWithoutMountDir(dir)}
                        className="ml-[18px] mt-1.5 text-[12px] font-medium text-primary underline-offset-2 hover:underline"
                      >
                        Use the folder without it
                      </button>
                    )}
                  </ProblemRow>
                </Fragment>
              ))}
              {storageDirs.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-[13px] text-muted-foreground">
                    No storage directories yet. Add one to start uploading templates and ISOs.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          )}
        </Panel>
      </section>

      {/* Templates table */}
      {!templates && templatesQuery.error && (
        <section className="mb-5">
          <div className="mb-3.5"><SectionHeading label="Templates" /></div>
          <Panel><LoadFailed compact what="templates" error={templatesQuery.error} onRetry={templatesQuery.refetch} /></Panel>
        </section>
      )}
      {!!templates?.length && (
        <section className="mb-5">
          <div className="mb-3.5"><SectionHeading label="Templates" /></div>
          <div className="panel overflow-x-auto">
            <table className={FILE_TABLE}>
              <FileCols />
              <thead>
                <tr className="table-head">
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Name</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">File</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Location</th>
                  <th className="px-5 py-2.5 text-right text-[12px] font-medium text-muted-foreground">Size</th>
                  <th aria-hidden />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {templates.map((t) => (
                  <tr key={sourceKey(t)} className="transition-colors hover:bg-surface/70">
                    <td className="truncate px-5 py-3 text-sm font-medium text-foreground" title={t.name}>{t.name}</td>
                    <td className="truncate px-5 py-3 font-mono text-xs text-muted-foreground" title={t.filename}>{t.filename}</td>
                    <td className="truncate px-5 py-3 text-xs text-muted-foreground" title={t.storageDirName}>{t.storageDirName}</td>
                    <td className="whitespace-nowrap px-5 py-3 text-right text-[12.5px] tabular-nums text-muted-foreground">{formatDisk(t.sizeGb)}</td>
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ISOs table */}
      {!isos && isosQuery.error && (
        <section className="mb-5">
          <div className="mb-3.5"><SectionHeading label="ISOs" /></div>
          <Panel><LoadFailed compact what="ISOs" error={isosQuery.error} onRetry={isosQuery.refetch} /></Panel>
        </section>
      )}
      {!!isos?.length && (
        <section className="mb-5">
          <div className="mb-3.5"><SectionHeading label="ISOs" /></div>
          <div className="panel overflow-x-auto">
            <table className={FILE_TABLE}>
              <FileCols />
              <thead>
                <tr className="table-head">
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Name</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">File</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Location</th>
                  <th className="px-5 py-2.5 text-right text-[12px] font-medium text-muted-foreground">Size</th>
                  <th aria-hidden />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {isos.map((iso) => (
                  <tr key={sourceKey(iso)} className="transition-colors hover:bg-surface/70">
                    <td className="truncate px-5 py-3 text-sm font-medium text-foreground" title={iso.name}>{iso.name}</td>
                    <td className="truncate px-5 py-3 font-mono text-xs text-muted-foreground" title={iso.filename}>{iso.filename}</td>
                    <td className="truncate px-5 py-3 text-xs text-muted-foreground" title={iso.storageDirName}>{iso.storageDirName}</td>
                    <td className="whitespace-nowrap px-5 py-3 text-right text-[12.5px] tabular-nums text-muted-foreground">{formatDisk(iso.sizeGb)}</td>
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* The server refuses this list while libvirt can't say which VMs there are: a
          partial one would mark live VMs' disks as orphaned, with a delete button beside
          them that really does remove the file. */}
      {vmDisksError && (
        <section>
          <div className="mb-3.5"><SectionHeading label="VM disks" /></div>
          <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-5 py-4">
            <WarnGlyph size={12} className="mt-1" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">The disks can't be listed right now</p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                {apiErrorMessage(vmDisksFailure, 'The server did not answer.')}
              </p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
                They are hidden meanwhile, as a disk that belongs to a VM could be shown as one to delete. This page
                keeps trying. If it goes on, look at libvirt on the host: <code className="font-mono">systemctl status libvirtd</code>
              </p>
            </div>
          </div>
        </section>
      )}

      {/* VM Disks table */}
      {!vmDisksError && !!vmDisks?.length && (
        <section>
          <div className="mb-3.5"><SectionHeading label="VM disks" /></div>
          <div className="panel overflow-x-auto">
            <table className={FILE_TABLE}>
              <FileCols actions />
              <thead>
                <tr className="table-head">
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Virtual machine</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">File</th>
                  <th className="px-5 py-2.5 text-left text-[12px] font-medium text-muted-foreground">Location</th>
                  <th className="px-5 py-2.5 text-right text-[12px] font-medium text-muted-foreground">Size on disk</th>
                  <th className="px-5 py-2.5 text-right text-[12px] font-medium text-muted-foreground" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {vmDisks.map((d) => (
                  <Fragment key={`${d.vmUuid}/${d.filename}`}>
                    <tr className="transition-colors hover:bg-surface/70">
                      <td className="px-5 py-3">
                        <div className="min-w-0">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="min-w-0 truncate text-sm font-medium text-foreground" title={d.vmName}>{d.vmName}</span>
                            {!d.vmExists && (
                              <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-amber-700 dark:text-amber-300">
                                <WarnGlyph size={9} /> Orphaned
                              </span>
                            )}
                            {d.vmExists && !d.attached && (
                              <Tooltip label="Kept from a disk this VM no longer uses. It can be attached again on the VM's page.">
                                <Link to={`/vms/${d.vmUuid}?tab=disks`} className="shrink-0 whitespace-nowrap text-[12px] text-primary underline-offset-2 hover:underline">
                                  Not attached
                                </Link>
                              </Tooltip>
                            )}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{d.vmUuid}</p>
                        </div>
                      </td>
                      <td className="truncate px-5 py-3 font-mono text-xs text-muted-foreground" title={d.filename}>{d.filename}</td>
                      <td className="truncate px-5 py-3 text-xs text-muted-foreground" title={d.storageDirName}>{d.storageDirName}</td>
                      <td className="whitespace-nowrap px-5 py-3 text-right text-[12.5px] tabular-nums text-muted-foreground">{d.sizeGb === null ? 'Unknown' : formatDisk(d.sizeGb)}</td>
                      <td className="py-3 pl-2 pr-5 text-right">
                        <DiskActions
                          disk={d}
                          downloading={downloadDisk.isPending}
                          onMove={() => setMoveDiskTarget(d)}
                          onDownload={() => downloadDisk.download({ vmUuid: d.vmUuid, filename: d.filename })}
                          onDelete={() => setDeleteTarget({ vmUuid: d.vmUuid, vmName: d.vmName, filename: d.vmExists ? d.filename : undefined })}
                        />
                      </td>
                    </tr>
                    <ProblemRow columns={5} problems={notesOnDiskFile(d)} />
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <MoveDialog
        open={moveDiskTarget !== null}
        onClose={() => setMoveDiskTarget(null)}
        itemLabel={moveDiskTarget ? `${moveDiskTarget.vmName} / ${moveDiskTarget.filename}` : ''}
        purpose="vmDisks"
        currentStorageDirId={moveDiskTarget?.storageDirId ?? ''}
        notes={moveDiskTarget?.vmExists ? `${moveDiskTarget.vmName} is pointed at the new place, and can't be started until the move is done.` : undefined}
        busy={moveVmDisk.isPending}
        onMove={async (storageDirId) => {
          if (!moveDiskTarget) return;
          await moveVmDisk.mutateAsync({
            vmUuid: moveDiskTarget.vmUuid,
            filename: moveDiskTarget.filename,
            storageDirId,
          });
        }}
      />

      <StorageDirDialog open={dirDialogOpen} onClose={() => setDirDialogOpen(false)} editing={editingDir} />

      <Dialog
        open={confirmDeleteDir !== null}
        onClose={() => setConfirmDeleteDir(null)}
        title="Remove storage directory"
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setConfirmDeleteDir(null)}>Cancel</Button>
            <Button
              variant="danger"
              size="sm"
              disabled={deleteStorageDir.isPending}
              onClick={async () => {
                if (!confirmDeleteDir) return;
                try {
                  await deleteStorageDir.mutateAsync({ id: confirmDeleteDir.id, keepFiles: leftBehind !== '' });
                  toast.success(`${confirmDeleteDir.name} removed`);
                  setConfirmDeleteDir(null);
                } catch (err) {
                  toast.error(apiErrorMessage(err, 'Failed to remove the storage directory'), { duration: 12_000 });
                }
              }}
            >
              {deleteStorageDir.isPending ? 'Removing…' : 'Remove'}
            </Button>
          </>
        }
      >
        <p className="text-sm text-foreground">
          Unregister <span className="font-mono">{confirmDeleteDir?.name}</span> from VirtPilot? Nothing in it is deleted.
          {leftBehind && ` Left there, and no longer listed: ${leftBehind}.`} VM disks have to be moved or deleted first.
        </p>
      </Dialog>

      <Dialog
        open={withoutMountDir !== null}
        onClose={() => setWithoutMountDir(null)}
        title={`Use ${withoutMountDir?.name ?? ''} without its volume`}
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setWithoutMountDir(null)}>Cancel</Button>
            <Button
              size="sm"
              disabled={updateStorageDir.isPending}
              onClick={async () => {
                if (!withoutMountDir) return;
                try {
                  await updateStorageDir.mutateAsync({ id: withoutMountDir.id, withoutMount: true });
                  toast.success(`${withoutMountDir.name} is used as it is now`);
                  setWithoutMountDir(null);
                } catch (err) {
                  toast.error(apiErrorMessage(err, 'Failed to change the storage directory'), { duration: 12_000 });
                }
              }}
            >
              {updateStorageDir.isPending ? 'Saving…' : 'Use the folder'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-[13.5px] text-foreground">
          <p>
            Only for a volume that is gone for good, once its files have been copied into{' '}
            <span className="font-mono text-[12.5px]">{withoutMountDir?.path}</span> on the host's own disk.
          </p>
          <p>
            VirtPilot then reads and writes the folder as it is now. Any file that isn't there shows as missing, and
            new ones land on the host's own disk. If the volume is only away for a while, mount it again instead.
          </p>
        </div>
      </Dialog>

      <DeleteDiskFilesDialog files={deleteTarget} onClose={() => setDeleteTarget(null)} />

      {/* Empty state */}
      {nothingYet && !!storageDirs?.length && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <HardDrive className="mb-3 h-5 w-5 text-muted-foreground" />
          <p className="text-sm font-semibold text-foreground">No storage yet</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Upload templates and ISOs to see disk usage here.
          </p>
        </div>
      )}
    </Layout>
  );
}
