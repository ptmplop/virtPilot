// Safe process execution helpers. ALWAYS pass arguments as an array; never
// build a shell command string from user input. This module is the single
// boundary where child processes start, so a future audit only has to read
// here to trust the rest of the codebase.

import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { setTimeout as sleep } from 'timers/promises';
import { promisify } from 'util';
import { config } from '../config.js';
import { HttpError } from '../lib/httpError.js';
import { buildVirshBatch, splitVirshBatch } from '../lib/virshBatch.js';
import type { TraceEntry } from './traceService.js';

// What the tools print is read by this program, so they are to print it in English whatever the host's language is.
export const toolEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C.UTF-8', LANGUAGE: '' });

const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number; encoding?: BufferEncoding; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }> & { child: ChildProcess };

interface RunOpts { timeout?: number; maxBuffer?: number; cwd?: string; trace?: TraceEntry[] }

// Render a stable trace line. Quote any arg containing whitespace or shell
// metacharacters so the trace reads as the operator typed it, but the actual
// invocation always uses the array — quoting here is cosmetic.
function renderCmd(file: string, args: readonly string[]): string {
  const parts = [file, ...args.map((a) => /[^\w@%+=:,./-]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)];
  return parts.join(' ');
}

export async function run(file: string, args: readonly string[], opts: RunOpts = {}): Promise<string> {
  const cmd = renderCmd(file, args);
  try {
    const running = execFileAsync(file, args, {
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      cwd: opts.cwd,
      env: toolEnv(),
    });
    // Nobody is there to answer a tool that asks something, and it would wait for ever.
    running.child.stdin?.end();
    const { stdout, stderr } = await running;
    const out = String(stdout).trim();
    const err = String(stderr).trim();
    if (opts.trace) opts.trace.push({ cmd, stdout: out, stderr: err, exitCode: 0 });
    return out;
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    if (opts.trace) {
      opts.trace.push({
        cmd,
        stdout: e.stdout?.toString().trim() ?? '',
        stderr: e.stderr?.toString().trim() ?? e.message ?? '',
        exitCode: typeof e.code === 'number' ? e.code : 1,
      });
    }
    throw err;
  }
}

// At boot libvirt lets nobody in until it has started every VM set to start with the host, which
// takes minutes with big ones or ones with a device passed through (measured: a minute for one).
// So until its first answer one command waits for it, for everybody.
let answered = false;
let asked: { since: number; done: Promise<unknown> } | undefined;

function ask(): { since: number; done: Promise<unknown> } {
  asked ??= {
    since: Date.now(),
    done: run('virsh', ['-c', config.libvirtUri, 'uri']).then(() => { answered = true; }, () => {}).finally(() => { asked = undefined; }),
  };
  return asked;
}

/** Whether libvirt has answered since this service started. What can do without it goes ahead. */
export const libvirtHasAnswered = (): boolean => answered;

/** For what can't, and has all the time in the world. */
export async function libvirtAnswers(): Promise<void> {
  while (!answered) {
    await ask().done;
    if (!answered) await sleep(5_000);
  }
}

// How long somebody who is waiting for a page is left without an answer.
const PATIENCE_MS = 8_000;

// virsh wrapper — prepends `-c <libvirtUri>` so callers don't have to.
export async function virsh(args: readonly string[], opts: RunOpts = {}): Promise<string> {
  if (!answered) {
    const { since, done } = ask();
    // A libvirt that isn't there says so at once, and then the command itself says it too.
    const settled = await Promise.race([done.then(() => true), sleep(Math.max(0, since + PATIENCE_MS - Date.now()), false, { ref: false })]);
    if (!settled) throw new HttpError(503, 'libvirt is not answering yet. When this host starts, it first starts every VM set to start with it, which can take a few minutes.');
  }
  try {
    return await run('virsh', ['-c', config.libvirtUri, ...args], { timeout: 30_000, ...opts });
  } catch (err) {
    // Killed at its timeout it has said nothing, and the message would be the command line.
    const ran = err as { killed?: boolean; stderr?: unknown };
    if (ran.killed && !String(ran.stderr ?? '').trim()) ran.stderr = 'error: libvirt did not answer in time';
    throw err;
  }
}

// Bounds the one argument it all goes in as, and how long a poll can hold one connection.
const BATCH_SIZE = 200;

// Read-only commands in one process: see lib/virshBatch. An answer is null where its command
// failed, and it's for the caller to say what that means. Killed at its timeout, it keeps what it
// had finished. Throws if it got nowhere, saying why and not the whole command line.
export async function virshBatch(commands: ReadonlyArray<readonly string[]>, opts: RunOpts = {}): Promise<Array<string | null>> {
  const answers: Array<string | null> = [];
  for (let i = 0; i < commands.length; i += BATCH_SIZE) {
    const part = commands.slice(i, i + BATCH_SIZE);
    const mark = `@@${randomUUID()}`;
    const stdout = await virsh([buildVirshBatch(part, mark)], opts).catch((err: { stdout?: unknown; stderr?: unknown }) => {
      if (err instanceof HttpError) throw err;
      const printed = String(err.stdout ?? '');
      if (printed.includes(`${mark}:`)) return printed;
      const said = String(err.stderr ?? '').trim();
      throw Object.assign(new Error(said || 'libvirt did not answer'), { stderr: said });
    });
    answers.push(...splitVirshBatch(stdout, mark, part.length));
  }
  return answers;
}

// Convenience wrapper for the legacy "swallow all errors" callers.
export async function runSafe(file: string, args: readonly string[], opts: RunOpts = {}): Promise<string | null> {
  try {
    return await run(file, args, opts);
  } catch {
    return null;
  }
}

// Privileged commands run via sudo so the install.sh sudoers rules are the
// single source of truth on what the unprivileged service is allowed to do
// as root. Use sparingly — most things should run unprivileged.
export async function sudo(file: string, args: readonly string[], opts: RunOpts = {}): Promise<string> {
  return run('sudo', ['-n', file, ...args], opts);
}

// Plain sudo stays in this service's sandbox, which hides some of the host and has more of it read-only.
// A unit of its own is outside that, and --pipe has it print here.
const IN_A_UNIT = ['systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--expand-environment=no', '--property=RuntimeMaxSec=30', '--'] as const;

/** A short command as root, outside the sandbox. */
export async function asRoot(file: string, args: readonly string[], trace?: TraceEntry[]): Promise<string> {
  const [unit, ...how] = IN_A_UNIT;
  return sudo(unit, [...how, file, ...args], { timeout: 40_000, trace });
}

/** The first bytes of a file, whoever's it is. Never to be shown to anybody: it can be any file of the host's. */
export async function firstBytesAsRoot(file: string, bytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const into = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); } });
  await runInto('sudo', ['-n', ...IN_A_UNIT, 'head', '-c', String(bytes), '--', file], into);
  return Buffer.concat(chunks);
}

export async function sudoSafe(file: string, args: readonly string[], opts: RunOpts = {}): Promise<string | null> {
  return runSafe('sudo', ['-n', file, ...args], opts);
}

// qemu-img wrapper that runs as libvirt-qemu via sudo. Required because
// libvirt's `dynamic_ownership=1` chowns VM disk files to libvirt-qemu when
// the domain starts (mode 0644 for the active disk, 0600 for snapshot
// overlays), so the unprivileged backend user can't write — and can't even
// read the 0600 overlay files. The sudoers rule in install.sh grants
// `virtpilot ALL=(libvirt-qemu) NOPASSWD: /usr/bin/qemu-img`, scoped to
// exactly this binary.
//
// Use this for any qemu-img call that touches an existing VM disk
// (everything under `${vmsDir}/${uuid}/`). Fresh-create calls in storageService
// don't need it — they write a brand-new file alongside virtpilot-owned
// templates.
export async function qemuImg(args: readonly string[], opts: RunOpts = {}): Promise<string> {
  return run('sudo', ['-n', '-u', 'libvirt-qemu', '/usr/bin/qemu-img', ...args], opts);
}

/**
 * Runs a command whose output is too big to hold, through whatever steps are given, the last of
 * which writes it. Fails if the command does, even with all of its output written.
 */
export async function runInto(file: string, args: readonly string[], ...steps: NodeJS.ReadWriteStream[] | [...NodeJS.ReadWriteStream[], NodeJS.WritableStream]): Promise<void> {
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], env: toolEnv() });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  try {
    const [, code] = await Promise.all([pipeline([child.stdout, ...steps] as ReadonlyArray<NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream>), ended]);
    if (code !== 0) throw Object.assign(new Error(stderr.trim() || `${file} failed`), { stderr, code });
  } catch (err) {
    child.kill();
    throw err;
  }
}
