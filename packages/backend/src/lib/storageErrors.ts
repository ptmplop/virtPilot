// What libvirt and QEMU say when it is a VM's storage that stops it, in words.

const REASONS: ReadonlyArray<readonly [RegExp, (file: string) => string]> = [
  [/No such file or directory/i, (file) => `${file} is not there, and this VM needs it.`],
  [/Permission denied/i, (file) => `VMs are not allowed to use ${file}. They run as the user libvirt-qemu, and if a folder is what keeps it out, the Storage page says which.`],
  [/Stale file handle/i, (file) => `${file} is on a share its server no longer knows. Unmount it and mount it again on the host.`],
];

/** Null for anything that isn't about storage. */
export function explainStorageFailure(raw: string): string | null {
  const locked = raw.match(/Failed to get "(?:write|consistent read|shared \\?"write\\?")" lock[\s\S]*?another process using the image(?: \[([^\]]+)\])?/i);
  if (locked) return `${locked[1] ?? "One of this VM's disks"} is in use by something else: a copy of it that is still being made, or another VM.`;
  const refused = raw.match(/Cannot access (?:storage|backing) file '([^']+)'(?: of storage file '[^']+')?(?: \([^)]*\))?: ([^\n]+)/)
    ?? raw.match(/Could not open '(\/[^']+)': (?:Could not open '\/[^']+': )?([^\n]+)/)
    ?? raw.match(/Unable to access (\/[^\n]+): ([^\n:]+)/);
  if (!refused) return null;
  const [, file, reason] = refused;
  return REASONS.find(([says]) => says.test(reason))?.[1](file) ?? `${file} could not be opened: ${reason.trim().replace(/\.$/, '')}.`;
}
