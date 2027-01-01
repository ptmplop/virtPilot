import fs from 'fs';
import { execSync } from 'child_process';
import { withNoBootAddress } from '../lib/domainEdits.js';
import { escapeXml } from '../lib/validate.js';

export function kvmAvailable(): boolean {
  return fs.existsSync('/dev/kvm');
}

function findEmulator(): string {
  const candidates = [
    '/usr/bin/qemu-system-x86_64',
    '/usr/local/bin/qemu-system-x86_64',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    return execSync('which qemu-system-x86_64', { timeout: 3000 }).toString().trim();
  } catch {
    return '/usr/bin/qemu-system-x86_64';
  }
}

interface OvmfPaths {
  code: string;
  codeSecboot: string;
  vars: string;
  varsMs: string;
}

function findOvmfPaths(): OvmfPaths | null {
  const candidates: OvmfPaths[] = [
    {
      code:        '/usr/share/OVMF/OVMF_CODE.fd',
      codeSecboot: '/usr/share/OVMF/OVMF_CODE.secboot.fd',
      vars:        '/usr/share/OVMF/OVMF_VARS.fd',
      varsMs:      '/usr/share/OVMF/OVMF_VARS.ms.fd',
    },
    {
      code:        '/usr/share/OVMF/OVMF_CODE_4M.fd',
      codeSecboot: '/usr/share/OVMF/OVMF_CODE_4M.secboot.fd',
      vars:        '/usr/share/OVMF/OVMF_VARS_4M.fd',
      varsMs:      '/usr/share/OVMF/OVMF_VARS_4M.ms.fd',
    },
    {
      code:        '/usr/share/edk2-ovmf/x64/OVMF_CODE.fd',
      codeSecboot: '/usr/share/edk2-ovmf/x64/OVMF_CODE.secboot.fd',
      vars:        '/usr/share/edk2-ovmf/x64/OVMF_VARS.fd',
      varsMs:      '/usr/share/edk2-ovmf/x64/OVMF_VARS.ms.fd',
    },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.code) && fs.existsSync(c.vars)) return c;
  }
  return null;
}

const EMULATOR = findEmulator();
const OVMF = findOvmfPaths();

export type CpuMode = 'host-passthrough' | 'host-model' | 'maximum';
export type FirmwareMode = 'uefi' | 'bios';

export interface NicDefinition {
  bridge: string;
  mac: string;
  model?: string;
  inboundKbps?: number;
  outboundKbps?: number;
  /** Set on a VXLAN: frames bigger than its bridge are dropped silently, so ping works and scp hangs. */
  mtu?: number;
}

/**
 * libvirt refuses <mtu> on any other model. On virtio it also reaches the guest's
 * driver as host_mtu, so the guest needs no configuration. Other models keep the
 * MTU the bridge gives the tap, and learn theirs from DHCP or cloud-init.
 */
function nicMtuXml(nic: NicDefinition): string {
  const mtu = Number(nic.mtu);
  return Number.isInteger(mtu) && mtu > 0 && (nic.model ?? 'virtio').startsWith('virtio')
    ? `\n      <mtu size="${mtu}"/>`
    : '';
}

export function buildInterfaceXml(nic: NicDefinition): string {
  const inKbps = Number(nic.inboundKbps);
  const outKbps = Number(nic.outboundKbps);
  const inb = Number.isFinite(inKbps) && inKbps > 0 ? `<inbound average="${Math.trunc(inKbps)}"/>` : '';
  const outb = Number.isFinite(outKbps) && outKbps > 0 ? `<outbound average="${Math.trunc(outKbps)}"/>` : '';
  const bandwidthXml = inb || outb ? `\n      <bandwidth>${inb}${outb}</bandwidth>` : '';
  return `    <interface type="bridge">
      <mac address="${escapeXml(nic.mac)}"/>
      <source bridge="${escapeXml(nic.bridge)}"/>
      <model type="${escapeXml(nic.model ?? 'virtio')}"/>${nicMtuXml(nic)}${bandwidthXml}
    </interface>`;
}

/** A disk VirtPilot made. What the guest deletes is given back to the host, and nothing is kept twice in memory. */
export function buildDiskXml({ file, target }: { file: string; target: string }): string {
  return `    <disk type="file" device="disk">
      <driver name="qemu" type="qcow2" discard="unmap" cache="none" io="native"/>
      <source file="${escapeXml(file)}"/>
      <target dev="${escapeXml(target)}" bus="virtio"/>
    </disk>`;
}

interface DomainXmlOptions {
  uuid: string;
  name: string;
  cpus: number;
  memoryMb: number;
  diskPath: string;
  cloudInitIsoPath?: string;
  installIsoPath?: string;
  nics: NicDefinition[];
  useKvm?: boolean;
  cpuMode?: CpuMode;
  firmware?: FirmwareMode;
  secureBoot?: boolean;
  nvramPath?: string;
  vtpm?: boolean;
}

/** A CD drive, with a disc in it or empty. */
export function buildDriveXml({ target, bus, file }: { target: string; bus: 'sata' | 'scsi'; file?: string }): string {
  return `    <disk type="file" device="cdrom">
      <driver name="qemu" type="raw"/>${file ? `\n      <source file="${escapeXml(file)}"/>` : ''}
      <target dev="${escapeXml(target)}" bus="${bus}"/>
      <readonly/>
    </disk>`;
}

/**
 * For the seed a second time. cloud-init looks for it as soon as the guest's root is there, and sees only
 * what the kernel or its initramfs has a driver for by then. Debian's cloud kernels before 13 have none for
 * SATA, and in Ubuntu's minimal images it is loaded too late, so up to 2.18.3 such a guest came up with
 * neither an address nor a user (measured). Others know only SATA by then: Windows without the driver, an
 * image made from a VM that had nothing else. cloud-init takes the first it finds.
 */
const VIRTIO_SCSI = '    <controller type="scsi" index="0" model="virtio-scsi"/>';

export function buildDomainXml(opts: DomainXmlOptions): string {
  // Callers only truthiness-check cpus/memoryMb, so a NaN can reach here and be
  // spliced into XML that virsh define persists. Coerce at the sink instead of
  // trusting every call site; the route validators are what return a clean 400.
  const cpus = Number.isFinite(Number(opts.cpus)) ? Math.trunc(Number(opts.cpus)) : 1;
  const memoryMb = Number.isFinite(Number(opts.memoryMb)) ? Math.trunc(Number(opts.memoryMb)) : 512;
  const memKb = memoryMb * 1024;
  const kvm = opts.useKvm ?? kvmAvailable();
  const domainType = kvm ? 'kvm' : 'qemu';
  const cpuMode = opts.cpuMode ?? 'host-passthrough';
  const cpuXml = kvm
    ? cpuMode === 'host-model'
      ? `<cpu mode="host-model"/>`
      : cpuMode === 'maximum'
        ? `<cpu mode="maximum" check="none" migratable="on"/>`
        : `<cpu mode="host-passthrough" check="none" migratable="on"/>`
    : `<cpu mode="custom" match="exact"><model fallback="allow">qemu64</model></cpu>`;

  const useUefi = (opts.firmware ?? 'uefi') === 'uefi';
  const useSecureBoot = useUefi && (opts.secureBoot ?? false);

  let loaderXml = '';
  if (useUefi && OVMF) {
    const loaderPath = useSecureBoot && fs.existsSync(OVMF.codeSecboot)
      ? OVMF.codeSecboot
      : OVMF.code;
    const secureAttr = useSecureBoot ? ' secure="yes"' : '';
    // Secure Boot requires pre-enrolled MS keys; fall back to empty vars if .ms.fd absent
    const varsTemplate = useSecureBoot && fs.existsSync(OVMF.varsMs)
      ? OVMF.varsMs
      : OVMF.vars;
    loaderXml = `
    <loader readonly="yes"${secureAttr} type="pflash">${loaderPath}</loader>
    <nvram template="${varsTemplate}">${escapeXml(opts.nvramPath ?? `/var/lib/libvirt/qemu/nvram/${opts.uuid}_VARS.fd`)}</nvram>`;
  }

  const nicsXml = opts.nics.map(buildInterfaceXml).join('\n');

  const isIsoInstall = !!opts.installIsoPath;
  const primaryCdromPath = isIsoInstall ? opts.installIsoPath! : opts.cloudInitIsoPath!;

  const xml = `<domain type="${domainType}">
  <name>${escapeXml(opts.name)}</name>
  <uuid>${escapeXml(opts.uuid)}</uuid>
  <memory unit="KiB">${memKb}</memory>
  <currentMemory unit="KiB">${memKb}</currentMemory>
  <vcpu placement="static">${cpus}</vcpu>
  <os>
    <type arch="x86_64" machine="q35">hvm</type>${loaderXml}
    ${isIsoInstall ? '<boot dev="cdrom"/>' : ''}
    <boot dev="hd"/>
  </os>
  <features>
    <acpi/>
    <apic/>
    ${useSecureBoot ? '<smm state="on"/>' : ''}
    ${kvm ? '<vmport state="off"/>' : ''}
  </features>
  ${cpuXml}
  <clock offset="utc">
    <timer name="rtc" tickpolicy="catchup"/>
    <timer name="pit" tickpolicy="delay"/>
    <timer name="hpet" present="no"/>
  </clock>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>destroy</on_crash>
  <pm>
    <suspend-to-mem enabled="no"/>
    <suspend-to-disk enabled="no"/>
  </pm>
  <devices>
    <emulator>${EMULATOR}</emulator>
    <controller type="pci" index="0" model="pcie-root"/>
    <controller type="pci" index="1" model="pcie-root-port"/>
    <controller type="pci" index="2" model="pcie-root-port"/>
    <controller type="pci" index="3" model="pcie-root-port"/>
    <controller type="pci" index="4" model="pcie-root-port"/>
    <controller type="pci" index="5" model="pcie-root-port"/>
    <controller type="pci" index="6" model="pcie-root-port"/>
    <controller type="pci" index="7" model="pcie-root-port"/>
    <controller type="pci" index="8" model="pcie-root-port"/>
    <controller type="pci" index="9" model="pcie-root-port"/>
    <controller type="pci" index="10" model="pcie-root-port"/>
    <controller type="pci" index="11" model="pcie-root-port"/>
    <controller type="pci" index="12" model="pcie-root-port"/>
    <controller type="pci" index="13" model="pcie-root-port"/>
    <controller type="pci" index="14" model="pcie-root-port"/>
    <controller type="pci" index="15" model="pcie-root-port"/>
${buildDiskXml({ file: opts.diskPath, target: 'vda' })}
${buildDriveXml({ target: 'sda', bus: 'sata', file: primaryCdromPath })}
${buildDriveXml({ target: 'sdb', bus: 'sata' })}
${isIsoInstall ? '' : `${VIRTIO_SCSI}\n${buildDriveXml({ target: 'sdc', bus: 'scsi', file: primaryCdromPath })}\n`}${nicsXml}
    <serial type="pty">
      <target type="isa-serial" port="0">
        <model name="isa-serial"/>
      </target>
    </serial>
    <console type="pty">
      <target type="serial" port="0"/>
    </console>
    <graphics type="vnc" port="-1" autoport="yes" listen="127.0.0.1">
      <listen type="address" address="127.0.0.1"/>
    </graphics>
    <video>
      <model type="vga" vram="16384" heads="1" primary="yes"/>
    </video>
    <rng model="virtio">
      <backend model="random">/dev/urandom</backend>
    </rng>
    <memballoon model="virtio">
      <stats period="5"/>
    </memballoon>
    <channel type="unix">
      <target type="virtio" name="org.qemu.guest_agent.0"/>
    </channel>
    ${opts.vtpm ? `<tpm model="tpm-tis">
      <backend type="emulator" version="2.0"/>
    </tpm>` : ''}
  </devices>
</domain>`;
  return isIsoInstall ? xml : withNoBootAddress(xml);
}

/** Generate a QEMU-compatible MAC address (52:54:00 OUI prefix) */
export function generateMac(): string {
  const bytes = Array.from({ length: 3 }, () =>
    Math.floor(Math.random() * 256).toString(16).padStart(2, '0')
  );
  return `52:54:00:${bytes.join(':')}`;
}
