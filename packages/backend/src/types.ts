export type VmStatus = 'running' | 'stopped' | 'paused' | 'crashed' | 'unknown';

export interface VmDisk {
  target: string;   // e.g. vda, vdb
  source: string;   // file path
  type: 'disk' | 'cdrom';
  bus: string;
  sizeGb?: number;
  bootOrder?: number;
  fileMissing?: boolean;   // true when source path no longer exists on disk
  problem?: string;        // what is wrong with its file or its storage, in words
  /** In only one of a running VM's definitions: 'live' has been detached and goes when it stops, 'saved' comes at its next start. */
  onlyIn?: 'live' | 'saved';
  /** What moving and downloading it go by: the name its own file is on record under, which with snapshots is not `source`. */
  file?: string;
  storageDirId?: string;   // where that file is
  storageDirName?: string;
}

export interface VmNic {
  mac: string;
  source: string;   // bridge name, however it is attached; a libvirt network VirtPilot doesn't know keeps its name
  /** How libvirt attaches it: 'bridge' for everything VirtPilot makes. */
  type?: string;
  /** What the saved definition calls it, when that differs. On a libvirt network in bridge or macvtap mode, a running VM says 'bridge' or 'direct' and the saved one 'network'. */
  savedType?: string;
  /** In only one of a running VM's definitions: 'saved' from its next start, 'live' until then. VirtPilot's own NICs are in both. */
  onlyIn?: 'live' | 'saved';
  model: string;
  target?: string;  // tap device
  inboundKbps?: number;   // average inbound rate limit, KiB/s (from guest perspective)
  outboundKbps?: number;  // average outbound rate limit, KiB/s
}

export interface Vm {
  id: string;       // libvirt UUID
  name: string;
  status: VmStatus;
  cpus: number;
  memoryMb: number;
  disks: VmDisk[];
  nics: VmNic[];
  vncDisplay?: string;
  vncPort?: number;
  guestAgent?: boolean;
  autostart?: boolean;
  /** Why QEMU paused it by itself, in words. */
  pausedBecause?: string;
  /** Stopped with its memory saved, as "Save" in virt-manager does. It goes on from there when it starts. */
  memorySaved?: boolean;
}

export interface VmSummary {
  id: string;
  name: string;
  status: VmStatus;
  cpus: number;
  memoryMb: number;
  guestAgent?: boolean;
  autostart?: boolean;
  /** Image the VM was created from — used to derive an OS logo on the client. */
  sourceTemplateFilename?: string;
  /** Recent CPU% samples (oldest→newest) for a roster sparkline. */
  cpuSpark?: number[];
}

export interface VmStatsSample {
  timestamp: number;
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  /** 'guest': the guest's balloon stats; 'host': it reports none, so the QEMU process's resident size. */
  memSource: 'guest' | 'host';
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
  vcpuCount: number;
}

export interface VmStatsResponse {
  current: VmStatsSample;
  history: VmStatsSample[];
}

export interface Template {
  name: string;
  filename: string;
  path: string;
  sizeGb: number;
  createdAt: string;
  storageDirId: string;
  storageDirName: string;
}

export interface Iso {
  name: string;
  filename: string;
  path: string;
  sizeGb: number;
  storageDirId: string;
  storageDirName: string;
}

export interface Settings {
  storageRoot: string;
  templatesDir: string;
  isosDir: string;
  vmsDir: string;
  defaultBridge: string;
  libvirtUri: string;
}

export interface VmSnapshot {
  name: string;
  createdAt: string;
  vmState: string;
  sizeBytes?: number;
  description?: string;
}

export interface CreateVmRequest {
  name: string;
  cpus: number;
  memoryMb: number;
  diskGb: number;
  templateFilename: string;
  bridge: string;
  cloudInit: {
    hostname: string;
    username: string;
    password: string;
    sshKeys?: string[];
  };
}
