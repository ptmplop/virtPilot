import { useEffect, useState } from 'react';
import { streamSse, type StreamHandle } from '@/lib/sseStream';

export interface UpgradeLine { type: 'out' | 'err' | 'meta'; text: string }

export interface UpgradeRun {
  lines: UpgradeLine[];
  /** 'refused': it was not started. 'lost': it was, and the server has not been heard of since. */
  state: 'running' | 'reconnecting' | 'ended' | 'refused' | 'lost';
  exitCode: number | null;
}

const TRY_EVERY_MS = 2_000;
const GIVE_UP_MS = 3 * 60_000;

/**
 * Starts an upgrade on the host and shows what it prints. It needs no page to go on, and on its way
 * it restarts nginx or VirtPilot, which ends the request. That is no failure: it is taken up again
 * until it has ended, and the server then says it all from the first line.
 */
export function useUpgradeRun(startUrl: string, followUrl: string, opening: string): UpgradeRun {
  const [run, setRun] = useState<UpgradeRun>({ lines: [{ type: 'meta', text: opening }], state: 'running', exitCode: null });

  useEffect(() => {
    let since: string | null = null;
    let lostAt = 0;
    let stopped = false;
    let handle: StreamHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const end = (state: UpgradeRun['state'], exitCode: number | null, line?: UpgradeLine) => {
      handle?.close();
      setRun((r) => ({ lines: line ? [...r.lines, line] : r.lines, state, exitCode }));
    };

    const watch = (url: string) => {
      let again = since !== null;
      handle = streamSse(url, localStorage.getItem('virtpilotToken') ?? '', ({ type, text }) => {
        lostAt = 0;
        if (type === 'since') {
          since = text;
          return;
        }
        if (type === 'done') return end(since === null ? 'refused' : 'ended', parseInt(text, 10));
        const line: UpgradeLine = { type: type === 'err' || type === 'meta' ? type : 'out', text };
        const fromTheTop = again;
        again = false;
        setRun((r) => ({ lines: fromTheTop ? [{ type: 'meta', text: opening }, line] : [...r.lines, line], state: 'running', exitCode: null }));
      }, (refused) => {
        if (stopped) return;
        if (since === null) return end('refused', null, { type: 'err', text: `\n${refused ?? 'The connection was lost before the server had said that it started. If it did, the Logs page says how it ended.'}\n` });
        lostAt ||= Date.now();
        if (Date.now() - lostAt > GIVE_UP_MS) return end('lost', null);
        setRun((r) => ({ ...r, state: 'reconnecting' }));
        timer = setTimeout(() => watch(`${followUrl}?since=${since}`), TRY_EVERY_MS);
      });
    };

    watch(startUrl);
    return () => {
      stopped = true;
      clearTimeout(timer);
      handle?.close();
    };
  }, [startUrl, followUrl, opening]);

  return run;
}
