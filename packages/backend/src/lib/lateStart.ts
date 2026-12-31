// What libvirt says of a VM that is set to start with the host and is off.

/**
 * Why a VM is off, from `virsh domstate --reason`: "shut off (failed)" is one that would not start.
 * libvirt only remembers until it is restarted itself, and says "unknown" from then on, as it does
 * of one that nobody has started since the host did.
 */
const reasonOff = (state: string | null): string | null => state?.trim().match(/^shut off \((\w+)\)/)?.[1] ?? null;

const startsWithHost = (info: string | null): boolean => /^Autostart:\s+enable/m.test(info ?? '');

/** libvirt tried to start it with the host, and couldn't. */
export const wasLeftOff = (info: string | null, state: string | null): boolean => startsWithHost(info) && reasonOff(state) === 'failed';

/** It still is, and nobody has had it running since or changed their mind about it. */
export const isStillLeftOff = (info: string | null, state: string | null): boolean => startsWithHost(info) && ['failed', 'unknown'].includes(reasonOff(state) ?? '');
