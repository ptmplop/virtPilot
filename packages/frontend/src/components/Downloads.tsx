import { useEffect } from 'react';
import { X } from 'lucide-react';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { Spinner } from '@/components/ui/Spinner';
import { useFollowDownload } from '@/hooks/useFollowDownload';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { useUploadProgressStore, type ActiveJob, type DownloadKind } from '@/store/uploadProgressStore';
import type { DownloadJob } from '@/types';

function DownloadCard({ what, active: { jobId, job } }: { what: DownloadKind; active: ActiveJob }) {
  useFollowDownload(what, jobId);
  const finishing = job.status === 'processing';
  const pct = job.totalBytes ? Math.round((job.bytesDownloaded / job.totalBytes) * 100) : undefined;

  return (
    <div className="mb-5 rounded-xl border border-border bg-card px-5 py-4">
      <div className="mb-2 flex min-h-5 items-center justify-between">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
          <Spinner className="h-3 w-3 shrink-0" />
          <span className="truncate">
            {finishing ? `${what === 'isos' ? 'Unpacking' : 'Checking'} ${job.filename} and putting it in its place` : `Downloading ${job.filename}`}
          </span>
        </span>
        {!finishing && (
          <div className="ml-4 flex shrink-0 items-center gap-3">
            <span className="font-mono text-xs text-muted-foreground">
              {job.totalBytes > 0 ? `${formatBytes(job.bytesDownloaded)} / ${formatBytes(job.totalBytes)}` : formatBytes(job.bytesDownloaded)}
            </span>
            <button
              type="button"
              // How it ended, this way or another, is for the hook above to say.
              onClick={() => void api.delete(`/api/${what}/download/${jobId}`).catch(() => {})}
              title="Cancel download"
              aria-label={`Cancel the download of ${job.filename}`}
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
      <ProgressBar pct={pct} indeterminate={finishing || pct === undefined} />
    </div>
  );
}

/** One card for each file the server is fetching by URL, whoever asked for it, and whether or not the page was open then. */
export function Downloads({ what }: { what: DownloadKind }) {
  const downloads = useUploadProgressStore((s) => s.downloads[what]);

  useEffect(() => {
    api.get<{ downloads: Array<DownloadJob & { jobId: string }> }>(`/api/${what}/download`).then(({ data }) => {
      const { putDownload, templateBulk } = useUploadProgressStore.getState();
      for (const { jobId, ...job } of data.downloads) {
        // The starter set has a card of its own.
        if (job.filename !== templateBulk?.current.filename) putDownload(what, { jobId, job });
      }
    }, () => { /* They go on without being shown. */ });
  }, [what]);

  return <>{downloads.map((active) => <DownloadCard key={active.jobId} what={what} active={active} />)}</>;
}
