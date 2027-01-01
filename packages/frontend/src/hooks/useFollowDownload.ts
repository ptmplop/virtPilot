import axios from 'axios';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { api, apiErrorMessage } from '@/lib/api';
import { useUploadProgressStore, type DownloadKind } from '@/store/uploadProgressStore';
import type { DownloadJob } from '@/types';

const ASK_EVERY_MS = 800;

/** Follows a file the server is fetching until it is in its place, or isn't going to be, and says which. */
export function useFollowDownload(what: DownloadKind, jobId: string): void {
  const qc = useQueryClient();
  useEffect(() => {
    const { putDownload, dropDownload } = useUploadProgressStore.getState();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const ended = (say: () => void) => {
      dropDownload(what, jobId);
      qc.invalidateQueries({ queryKey: [what] });
      qc.invalidateQueries({ queryKey: ['storage-dirs'] });
      say();
    };
    const ask = async () => {
      try {
        const { data: job } = await api.get<DownloadJob>(`/api/${what}/download/${jobId}`);
        if (stopped) return;
        if (job.status === 'done') return ended(() => toast.success(`${job.filename} downloaded`));
        if (job.status === 'cancelled') return ended(() => toast.info('Download cancelled'));
        if (job.status === 'error') return ended(() => toast.error(`${job.filename} was not downloaded: ${job.error}`, { duration: 15_000 }));
        putDownload(what, { jobId, job });
      } catch (err) {
        if (stopped) return;
        // The server no longer knows of it: it was restarted, and the download ended with it. Anything else can pass.
        if (axios.isAxiosError(err) && err.response?.status === 404) return ended(() => toast.warning(apiErrorMessage(err, 'The download is no longer running'), { duration: 10_000 }));
      }
      timer = setTimeout(() => void ask(), ASK_EVERY_MS);
    };
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [what, jobId, qc]);
}
