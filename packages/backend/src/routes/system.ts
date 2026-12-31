import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { Router, type Request, type Response } from 'express';
import { config, VERSION } from '../config.js';
import { listPhysicalNics } from '../services/networkService.js';
import { getHistory, takeSample } from '../services/statsService.js';
import { type SystemMetricsRange, getSystemMetricsHistory } from '../services/systemMetricsService.js';
import { run, runSafe } from '../services/safeExec.js';
import { followUpgrade, hostUpdates, startUpgrade, upgradeUnfinished, type Upgrade } from '../services/hostUpgrades.js';
import { createRateLimiter } from '../lib/rateLimit.js';
import { requireCode } from '../middleware/stepUp.js';
import { HttpError, failureOf, sendFailure } from '../lib/httpError.js';

export const systemRouter = Router();

const GITHUB_REPO = 'ptmplop/virtPilot';
const EXPECTED_REMOTE_PATTERNS = [
  'github.com/ptmplop/virtPilot',
  'github.com:ptmplop/virtPilot',
];

systemRouter.get('/info', async (_req, res) => {
  try {
    const [cpuRaw, loadRaw] = await Promise.all([
      fs.readFile('/proc/cpuinfo', 'utf8'),
      fs.readFile('/proc/loadavg', 'utf8'),
    ]);

    const modelMatch = cpuRaw.match(/^model name\s*:\s*(.+)$/m);
    const cpuModel = modelMatch ? modelMatch[1].trim() : 'Unknown';

    // Count distinct physical-id+core-id pairs; fall back to logical count
    const cores = new Set<string>();
    for (const block of cpuRaw.split('\n\n')) {
      const phys = block.match(/^physical id\s*:\s*(\d+)/m)?.[1];
      const core = block.match(/^core id\s*:\s*(\d+)/m)?.[1];
      if (phys !== undefined && core !== undefined) cores.add(`${phys}-${core}`);
    }
    const cpuCores = cores.size > 0 ? cores.size : (cpuRaw.match(/^processor\s*:/gm) ?? []).length;

    const loadParts = loadRaw.trim().split(/\s+/);
    const load: [number, number, number] = [
      parseFloat(loadParts[0] ?? '0'),
      parseFloat(loadParts[1] ?? '0'),
      parseFloat(loadParts[2] ?? '0'),
    ];

    let kernelVersion = 'unknown';
    try {
      kernelVersion = (await run('uname', ['-r'], { timeout: 3000 })).trim();
    } catch { /* non-Linux or restricted */ }

    let qemuVersion = 'unknown';
    try {
      const stdout = await run('qemu-system-x86_64', ['--version'], { timeout: 3000 });
      const m = stdout.match(/version\s+([^\s(]+)/i);
      if (m) qemuVersion = m[1];
    } catch { /* qemu not installed */ }

    res.json({ hostname: os.hostname(), cpuModel, cpuCores, load, kernelVersion, qemuVersion, uptimeSeconds: Math.round(os.uptime()) });
  } catch (err) {
    sendFailure(res, err);
  }
});

systemRouter.get('/nics', async (_req, res) => {
  try {
    const nics = await listPhysicalNics();
    res.json({ nics });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

systemRouter.get('/stats', async (_req, res) => {
  try {
    const current = await takeSample();
    const history = getHistory();
    res.json({ current, history });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Persistent host metrics history (SQLite-backed). Mirrors the per-VM
// /api/vms/:name/metrics endpoint so the dashboard can offer the same
// Live / 1h / 24h ranges as the per-VM Metrics tab.
systemRouter.get('/metrics', (req, res) => {
  // Long ranges are served from the hourly rollup; anything unrecognised
  // falls back to the live view rather than erroring.
  const requested = String(req.query.range ?? '');
  const range = (['1h', '24h', '7d', '30d'].includes(requested) ? requested : '1h') as SystemMetricsRange;
  try {
    const history = getSystemMetricsHistory(range);
    res.json({ range, history });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// ─── Upgrades ────────────────────────────────────────────────────────────────

// The host's packages, or VirtPilot itself: see services/hostUpgrades. What one prints is sent as it
// comes. It restarts nginx or this service on its way, and with them ends the request that shows
// it, so the page is told since when it runs, and takes it up again from there.

async function stream(req: Request, res: Response, which: Upgrade, begin: () => Promise<{ since: number; note?: string }>): Promise<void> {
  res.setHeader('Content-Type', 'text/event-stream');
  // no-transform keeps it from being compressed. Compressed, nothing left here until 64 KB had been
  // printed or it had ended, and the page took the restart on the way for a refusal (measured).
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const write = (type: string, text: string) => res.write(`data: ${JSON.stringify({ type, text })}\n\n`);
  let stop: (() => void) | undefined;
  let closed = false;
  req.on('close', () => {
    closed = true;
    stop?.();
  });
  try {
    const { since, note } = await begin();
    if (closed) return;
    write('since', String(since));
    if (note) write('meta', note);
    stop = followUpgrade(which, since, (text) => write('out', text), (exitCode) => {
      write('done', String(exitCode));
      res.end();
    });
  } catch (err) {
    write('err', `${failureOf(err).error}\n`);
    write('done', '1');
    res.end();
  }
}

/** Shows one that was started, running or not, and starts none. */
const follow = (which: Upgrade) => async (req: Request, res: Response): Promise<void> => {
  const since = Number(req.query.since);
  if (!Number.isInteger(since) || since <= 0) return sendFailure(res, new HttpError(400, 'Say since when it has been running.'));
  await stream(req, res, which, async () => ({ since }));
};

systemRouter.get('/apt', async (_req, res) => {
  try {
    res.json(await hostUpdates());
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

systemRouter.get('/apt/upgrade', (req, res) => stream(req, res, 'packages', async () => {
  const { since, joined } = await startUpgrade('packages');
  return { since, note: joined ? 'An upgrade is running already. This is what it has printed so far.\n' : undefined };
}));

systemRouter.get('/apt/upgrade/follow', follow('packages'));

// ─── VirtPilot self-upgrade ──────────────────────────────────────────────────

interface CachedRelease {
  tag: string;
  version: string;
  body: string;
  htmlUrl: string;
  publishedAt: string;
  fetchedAt: number;
}

let releaseCache: CachedRelease | null = null;
const RELEASE_CACHE_TTL_MS = 10 * 60 * 1000;

/** The latest release. With `problem`, GitHub didn't say this time, and `release` is what it said last, if anything. */
async function getLatestRelease(force = false): Promise<{ release: CachedRelease | null; problem: string | null }> {
  if (!force && releaseCache && Date.now() - releaseCache.fetchedAt < RELEASE_CACHE_TTL_MS) {
    return { release: releaseCache, problem: null };
  }
  const unanswered = (problem: string) => ({ release: releaseCache, problem });
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'virtpilot' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 403 || res.status === 429) return unanswered('GitHub takes no more requests from this address for now.');
    if (!res.ok) return unanswered(`GitHub answered with status ${res.status}.`);
    const data = (await res.json()) as {
      tag_name?: string; body?: string; html_url?: string; published_at?: string;
    };
    if (!data.tag_name) return unanswered('GitHub named no release.');
    releaseCache = {
      tag: data.tag_name,
      version: data.tag_name.replace(/^v/, ''),
      body: data.body ?? '',
      htmlUrl: data.html_url ?? '',
      publishedAt: data.published_at ?? '',
      fetchedAt: Date.now(),
    };
    return { release: releaseCache, problem: null };
  } catch {
    return unanswered('GitHub could not be reached from this host.');
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

async function inspectRepo(): Promise<{ ok: boolean; reason?: string; remoteUrl?: string }> {
  try {
    await fs.access(path.join(config.repoDir, '.git'));
  } catch {
    return { ok: false, reason: `No .git directory at ${config.repoDir}` };
  }
  try {
    const stdout = await run('git', ['remote', 'get-url', 'origin'], {
      cwd: config.repoDir, timeout: 5_000,
    });
    const url = stdout.trim();
    const matches = EXPECTED_REMOTE_PATTERNS.some((p) => url.includes(p));
    if (!matches) return { ok: false, reason: `Unexpected git remote: ${url}`, remoteUrl: url };
    return { ok: true, remoteUrl: url };
  } catch (err) {
    return { ok: false, reason: `git remote check failed: ${String(err)}` };
  }
}

systemRouter.get('/version', async (req, res) => {
  const force = req.query.force === '1' || req.query.force === 'true';
  const [{ release: latest, problem: checkProblem }, repo, unfinished] = await Promise.all([getLatestRelease(force), inspectRepo(), upgradeUnfinished()]);
  const updateAvailable = !!latest && compareVersions(latest.version, VERSION) > 0;
  res.json({
    current: VERSION,
    latest: latest?.version ?? null,
    latestTag: latest?.tag ?? null,
    releaseUrl: latest?.htmlUrl ?? null,
    releaseNotes: latest?.body ?? null,
    publishedAt: latest?.publishedAt ?? null,
    updateAvailable,
    unfinished,
    checkProblem,
    repoOk: repo.ok,
    repoReason: repo.reason ?? null,
    repoPath: config.repoDir,
  });
});

// Rate-limit the upgrade endpoint so it can't be invoked in a tight loop.
// 1 attempt per 5 minutes is plenty (an upgrade takes minutes anyway).
const upgradeLimiter = createRateLimiter('upgrade', {
  windowMs: 5 * 60_000,
  max: 1,
  blockMs: 60_000,
  message: 'An upgrade was started less than five minutes ago. Give it time to finish before trying again.',
});

// With two-factor authentication on it takes a code: a stolen session could
// otherwise push a malicious tag through here. That comes first, or a mistyped
// one would use up the only attempt the limiter allows.
systemRouter.get('/upgrade', requireCode('upgrade VirtPilot', (req) => req.query.totp), upgradeLimiter, (req, res) => stream(req, res, 'virtpilot', async () => {
  const repo = await inspectRepo();
  if (!repo.ok) throw new HttpError(409, `Cannot upgrade: ${repo.reason}`);
  // Whatever npm did to it, update.sh's `git pull --ff-only` must not stop over it.
  await runSafe('git', ['checkout', '--', 'package-lock.json'], { cwd: config.repoDir, timeout: 5_000 });
  const { since, joined } = await startUpgrade('virtpilot');
  return { since, note: joined ? 'An upgrade is running already. This is what it has printed so far.\n' : undefined };
}));

systemRouter.get('/upgrade/follow', follow('virtpilot'));
