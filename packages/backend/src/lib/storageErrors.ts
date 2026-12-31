// What libvirt and QEMU say when it is a VM's storage that stops it, in words.

/**
 * Where this service's own unit keeps it from looking (ProtectHome, PrivateTmp), and every program it
 * starts. libvirt isn't kept out, so a file that is not there to VirtPilot can well be there to a VM.
 */
export const isKeptFromUs = (file: string): boolean => /^\/(?:home|root|run\/user|tmp|var\/tmp)\//.test(file);

/** Whether an error with this code means that VirtPilot was kept from looking at a file, rather than having looked. */
export const isKeptOut = (file: string, code: unknown): boolean => code === 'EACCES' || code === 'EPERM' || (code === 'ENOENT' && isKeptFromUs(file));

/** The same of what qemu-img says. */
export const saysClosed = (file: string, said: string): boolean =>
  /Permission denied/i.test(said) || (isKeptFromUs(file) && /No such file or directory/i.test(said));

/** For an image that VirtPilot has to read or change itself, and that neither it nor QEMU's user may open. */
export const closedInWords = (file: string): string => (isKeptFromUs(file)
  ? `VirtPilot can't work on ${file}, as its service is kept out of /home, /root and /tmp. Move the file to another folder and give its new path in the VM's definition (virsh edit).`
  : `${file} is closed to libvirt-qemu, the user that VMs run as, so VirtPilot can't work on it either. libvirt opens a VM's own disks to it while the VM runs. If it is a folder that keeps it out, the Storage page says which.`);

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
  // Said by qemu-img it is about what VirtPilot was doing with the file, and says nothing about a VM.
  if (/^qemu-img: /m.test(raw) && saysClosed(file, reason)) return closedInWords(file);
  return REASONS.find(([says]) => says.test(reason))?.[1](file) ?? `${file} could not be opened: ${reason.trim().replace(/\.$/, '')}.`;
}
