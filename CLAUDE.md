# VirtPilot — KVM Manager

Web-based KVM/QEMU management UI. Monorepo with Express backend + Vite/React frontend.

## Project Structure

```
packages/backend/   Express + TypeScript — wraps virsh/libvirt
packages/frontend/  Vite + React 18 + TypeScript + Tailwind CSS v3
```

## Stack

- **Backend**: Express, TypeScript, node-pty (console WebSocket), multer (file uploads), ws
- **Frontend**: Vite, React 18, TypeScript, Tailwind CSS v3, React Query, Zustand, Axios, xterm.js
- **VM management**: libvirt via `virsh` CLI (requires `libvirt-daemon-system` on host)
- **Cloud-init**: generates `meta-data`/`user-data`, builds `seed.iso` with `genisoimage`

## Starting

Node 24 is what the installer sets up and CI runs; 20 is the oldest that works (update.sh lets a host that can't get
24 stay on it), so use nothing newer than Node 20 has.

### Backend
```bash
cd packages/backend
cp .env.example .env   # edit storage paths and bridge
npx tsx src/index.ts
```
Backend listens on port 3001.

### Frontend
```bash
cd packages/frontend
npx vite
```
Frontend at http://localhost:5174. Proxies `/api` and `/ws` to backend.

## Install (from monorepo root)
```bash
npm install
```
A dependency whose install script it can't work without goes in `allowScripts` in the root `package.json`: npm 12 runs
no others, and `better-sqlite3` and `node-pty` are then simply missing at run time.

## Production install (target host)

Standard install path is `/usr/local/virtpilot`. The one-liner bootstrap clones (or pulls) the repo there and hands off to `install.sh`:

```bash
curl -fsSL https://raw.githubusercontent.com/ptmplop/virtPilot/main/bootstrap.sh | sudo bash
```

`install.sh` requires running from inside a git clone (an upgrade is `update.sh`, which puts the tree on `origin/main`, runs the new version of itself, and rebuilds). It writes `VIRTPILOT_REPO_DIR=…` into `packages/backend/.env` so the backend can locate `update.sh` independently of `process.cwd()`.

Both build with `scripts/build.sh`: beside the install folder, in `/usr/local/.virtpilot-build`, and only what is complete is moved into place. `npm ci` begins by deleting what is there, so before 2.18.0 a download that broke off left a VirtPilot that didn't start again (measured). Both write the version to `.installed-version` once all is done. A running version that isn't the one in it has some of its upgrade missing: the dashboard offers **Finish upgrade** (`update.sh` again), and `noteUnfinishedUpgrade` runs `update.sh --boot-image` at once, as that part can't wait for somebody to press it. An `update.sh` from before 2.8.0 does the whole upgrade itself instead of handing over to the one it fetched, so what a new version sets up on the host is always missing after one.

## Host Requirements (Debian/Ubuntu)
```bash
apt install libvirt-daemon-system libvirt-clients qemu-kvm qemu-utils genisoimage
usermod -aG libvirt $USER
```

## Key Design Decisions

- VM/network state is derived live from libvirt via `virsh` commands — no DB caching
- A small embedded SQLite database (`$STORAGE_ROOT/virtpilot.db`) holds state libvirt doesn't track itself (metrics history, storage directories, the mounts they were seen on, revoked sessions, upgrades under way). See [DATABASE.md](DATABASE.md) for schema, migrations, and how to add new tables. Driver: `better-sqlite3` (synchronous, prebuilt for Node 22 and newer). When a feature needs persistent state across restarts that doesn't fit the live-from-libvirt model, add a migration in `services/db.ts` rather than inventing a new JSON file
- The JSON files that are there go through `lib/jsonFile.ts`: read with `readJsonList` (no file is an empty list, one that can't be read is an error, never an empty list, as the next change would write that back) and replaced whole with `replaceFile` (write, sync, rename). Each has one queue for its changes, with the read inside it
- **Failures**: throw what is meant for a person as an `HttpError` (`lib/httpError.ts`, with `badRequest`, `conflict` and so on); `failureOf` turns the rest, libvirt's and qemu-img's included, into a status and words. Never send `err.message`: it is the command line
- **Anything run as root with a life of its own runs in a systemd unit, never as this service's child**, sudo included. A child is in the service's sandbox, where `ProtectKernelModules` makes `/lib/modules` empty: before 2.18.0 "Upgrade all" ran apt that way, every initramfs rebuilt by it held no drivers, and hosts didn't come back from their next reboot (measured). It also dies with the service, which a package upgrade can restart. `services/hostUpgrades.ts` runs both upgrades, with their output from the journal and their end from systemd (`lib/unitState.ts`: a oneshot unit is `activating` while it runs, so `is-active` can't be asked), and picks a run up again after a restart. Before the upgrade of the packages it mounts `/boot` if a power cut cost it its mount (fsck at boot can, measured on 24.04), and finishes what one cut short: apt does nothing until then, though `apt-get -s` still answers as if it would (`finish_packages` and `mount_boot` in `update.sh` are the same). What a page is sent as it happens needs `Cache-Control: no-transform`, or `compression()` keeps it from every browser until the end; curl shows that only with `--compressed`
- **Every running VM takes 1024 of `fs.aio-max-nr`**, for the `io="native"` of its disks, and Linux allows 65536 on the whole host: before 2.18.4 the 65th VM didn't start. `raise_aio_limit` sets it to 1048576 in `/etc/sysctl.d/00-virtpilot.conf`, the first file that is read, so that an operator's own counts. Whatever the host has to be set up for goes into `install.sh` and `update.sh` alike, as an upgrade never runs the former, and its removal into `uninstall.sh`
- **VirtPilot's own memory has to stay small.** Every process it starts is a fork that copies its page tables, and nothing else is served meanwhile: 2.5 ms at 150 MB, 14 ms at 800 MB (measured), and most pages start several. What one of the 64 threads for files (`lib/threadPool.ts`) has allocated stays with it for good, as glibc gives each a store of its own, and checking a password takes 16 MB. So the unit has `MALLOC_ARENA_MAX=2`; without it 2.18.0 to 2.18.4 grew to a gigabyte. Most checks restart VirtPilot, and hide such growth: section 27 of QA.md is one process under all of them
- **A host command gets no input** (`run` in `services/safeExec.ts` closes it), so one that asks something fails instead of waiting for ever. What is made the first time it is needed is made once, and whoever asks meanwhile waits for it, as in `services/hostKey.ts`: before 2.18.3 two VMs made at the same moment on a new host each started `ssh-keygen`, and the second one waited to be told whether to overwrite (measured)
- Console: WebSocket at `/ws/console?vm=<uuid>` → ONE shared node-pty `virsh console --force` per VM
  (a second `--force` kicks the first, so sockets share it; backlog replay, banner filter and exit reasons in
  `lib/serialConsole.ts`). `/ws/ssh` → ssh2, `/ws/vnc` → QEMU's VNC socket (QEMU shares it between viewers).
  The console window is `packages/frontend/src/components/console/` (tabs, split panes, sessions)
- Storage layout: `$STORAGE_ROOT/{templates,isos,vms,cloud-init}`, and `{templates,isos,vms}` in every other storage directory. A VM's NVRAM and `name.txt` are always under `$STORAGE_ROOT/vms/<uuid>`, its seed in `cloud-init`
- **A storage directory can be a SAN's or a NAS's, and can go away.** Without its mount the path is still there as an empty folder on the disk underneath, and a server that has gone makes every call that touches it wait, for ever on NFS, each holding one of this process's threads. So ask `services/storageHealth.ts` first (`assertFolderReady`, or `assertReady` and `assertFileReady` in `storageDirService`), before "is the file there" too: it reads the kernel's mount list, which never waits, knows from `known_mounts` and fstab where the folder belongs, and has another process find out whether it answers. What an automounter mounts on use is taken off again when idle, so `mountsFor` has it mounted before anything is said of it. A refusal carries `storageAway`, which is what lets the UI offer to forget what can't be deleted. NFS keeps neither libvirt's owner notes nor root's rights: `openToQemu`, `openOnShares` and `takeBack` see to modes and owners
- **Room is asked for before writing** (`lib/diskRoom.ts`, `services/copyRoom.ts`): a disk filled to the last byte pauses every VM on it that has to write. A file system that says 0 for its size (some FUSE and shares) has given no answer, and isn't full. A file on its way in is `.vp-incoming-<host>-<run>-*` beside its place, renamed when whole (`lib/moveFile.ts`), and swept at startup if an earlier run of this host left it
- **A folder on a NAS can be another host's too.** So what is in one says nothing about whose it is: go by this host's records (`vm_disk_locations`), sweep only names this host made, and don't take a VM libvirt has never heard of for a deleted one (`otherHostOf` in `backupService`: before 2.18.0 two hosts with one backup folder deleted each other's backups by age, measured). A disk names its template by path, which can be a file of the other
  host's own, so a template with only such disks on it is a question (`UnlessAnyway`, `lib/templateUse.ts`: the same request
  with `anyway=true` goes ahead), never a refusal for good. This host's VMs and the disks kept from them always are one
- **A file VirtPilot can't open can still be one libvirt can.** A disk that virt-manager or `virt-install` makes is root's alone while its VM is off (libvirt hands it to `libvirt-qemu` at start and back at stop), and the unit's `ProtectHome` and `PrivateTmp` hide `/home`, `/root` and `/tmp` from the service and all it starts, so a file there reads as ENOENT. 2.18.0 to 2.18.2 refused to start such VMs. So: a page and a start never go by `fileExists` but by `mayBeThere`, and pass over `ImageClosed` with `ifClosed(instead)`; work on a stopped VM's images begins with `openDisks`, which gives root's own regular files to `libvirt-qemu` and leaves anybody else's alone; what then still answers `ImageClosed` is left to libvirt where it can do it (snapshots inside an image) and is refused in words otherwise; and a guard that would do harm by not knowing (is this file under somebody's disk?) reads the header as root, with `evenIfClosed`. `qemu-img` itself never runs as root: an image can name any file. QA.md 5.5 is the check
- **A new refusal must not stop what worked without it.** Of some 300 added in 2.18.0, six stopped set-ups that 2.17.0 and libvirt take: files only this service can't open (above), shares mounted on use, file systems without figures, a wide route into a tunnel (`parseHostRoutes`: the host is on a network only if one of its addresses is), a disc with `startupPolicy='optional'`, and qcow2 disks that are no files (`isElsewhere` in `snapshotService`: a pool's volume, a block device; their snapshots are left to libvirt). None was in a test, as every test VM was VirtPilot's own. What can't be told is no reason to refuse, and libvirt is asked before the answer is no. QA.md 5.5, 11 and 21 have the checks
- What an uploaded image says about itself is read from its own bytes (`lib/qcow2.ts`), never with `qemu-img info`, which opens whatever file the image names. A raw image is never taken for a layer because it looks like one: its bytes are the guest's
- VM creation (`services/vmCreateService.ts`): qcow2 overlay from the template, cloud-init ISO, domain XML, `virsh define`. Whatever can be refused is refused before anything is made, and a later failure undoes all of it. The seed is in two CD drives, on SATA and on virtio-scsi (`VIRTIO_SCSI` in `xmlBuilder.ts`): cloud-init looks for it before udev has loaded every driver, and no one bus is there by then in every image. What is a seed is told by its file's name (`isSeed`), never by its drive, nor by its folder: a backup's definition can be from a host that keeps its data elsewhere
- **What a VM is and has** comes from `services/domain.ts` (`findVm`, `needVm`, `isLive`, `readVmDisks`, `readDefinitions`, `changeDefinition`). Disks come from the definition's XML, never from `virsh domblklist`, whose table can't be split: paths may have spaces. Changes are made to the text libvirt wrote, so what isn't being changed stays
- **A guest's NICs have to be without an address when cloud-init comes to name them.** Ubuntu's cloud image from 25.10 on asks for one on every NIC in its initramfs (dracut's `zzzz-dracut-default.network`) and hands it on to the system it starts, and cloud-init refuses to rename a NIC that has one (`[busy]`), so where a DHCP server answered at once most first boots took one to three minutes, and 3 of 6 VMs with a fixed address came up at another one (measured on 26.04, 2.18.3). `withNoBootAddress` (`lib/domainEdits.ts`) gives systemd a `.network` file through the VM's SMBIOS OEM strings (a `network.network.*` credential, systemd 256 and newer): dracut's own, but not for the initramfs, which has no name yet and calls itself `localhost` (`Host=!localhost`). dracut writes its own only where there is no other, so nothing asks for an address there, and ours has to do all that one does, which is more than it looks: the file stays in `/run`, and in the running guest it is what gets an address for a NIC that was added later, or for a copy's where cloud-init is off. An initramfs made in the guest, as after a kernel update, has the guest's name and does ask; there `KeepConfiguration=no` has the address dropped as it ends. That line alone didn't do: networkd up to 259.9 leaves an address on the NIC that it got within its last few milliseconds (168 of 300 tries at stopping it then, measured; [fixed in 259.10](https://github.com/systemd/systemd/commit/830b60ae1f)). Whatever makes a seed puts it in the definition, a copy has its source's. It is limited to `root=LABEL=cloudimg-rootfs` on the kernel's command line, as Debian 13 and RHEL 10 take such files too, and a guest may have nothing else for its network. Three ways that don't do: naming the NICs beforehand with `.link` files, as udev can't swap `eth0` and `eth1` (`File exists`, measured on a clone whose NICs aren't listed in the order they have on the bus); having the initramfs leave the VM's NICs alone (`Unmanaged=yes`), which left those two without a network (measured); and fw_cfg, where QEMU takes no line break (QA.md 5.7)
- **One thing at a time holds a VM's disks** (`services/vmHold.ts`): a move, merge, restore, copy, snapshot or start. What would clash is refused in words with 409. New work on disks takes a hold with `whileHolding` and says what it keeps from happening
- Networking: a VM's NIC is on a bridge, which belongs to a NAT network, a managed bridge or a VXLAN that VirtPilot made as a libvirt network, or was there before and is only connected
- NAT and managed bridge names: `vp0`, `vp1`, ... (libvirt network names: `virtpilot-{uuid8}`); VXLANs: bridge `vpbr<ID>`, device `vpx<ID>`
- A VM's firewall has two halves, built from the same rules. **At the tap** (`lib/bridgeFilter.ts`): nftables `table bridge virtpilot`, chains `vp-in-{uuid8}` and `vp-out-{uuid8}`, reached by tap name through two maps from three hooks: forward (port to port), output (the host's IP stack to a port: routed traffic in, DNAT'd forwards) and input (a port up to the host: routed traffic out). Keyed on the tap, so no address a guest picks gets around it, and flood copies are filtered too; bridged frames never reach FORWARD without br_netfilter (measured). Frames from or to the host's own IPv4 addresses (`host_v4`) are the host's business and pass, as in FORWARD (IPv4 drops a forwarded packet claiming one; IPv6 forwards it, even a link-local one sent back out the way it came, so IPv6 gets no pass, measured): DHCP, DNS, the SSH console, and a forward translated to the gateway, which FORWARD filters. An allow there is `return`, so a frame between two VMs still answers to both. Every connection through them is tracked and carries a `ct mark` (`bridgeMark`, unique per VM): top half who started it, bottom half who let it in, so "established" and its ICMP errors count only a VM's own (a guest can otherwise forge a connection's first frame on a bridge, measured), and a fragment passes only on its connection's mark: tracking reassembles bridged fragments, and a blanket fragment pass let lone fragments through a default of drop (measured). `markOpenConnections` gives a VM's open connections its mark at its first Apply, or they drop. **By address** (iptables `VP-IN-{uuid8}`, `VP-OUT-{uuid8}`, jumped to from FORWARD): every routed NIC's address and every forward's, as only it sees a translated forward's real client, and its explicit allow is ACCEPT, which lets in what libvirt refuses for that rule. VXLAN NICs get no jump (it would sit above libvirt's isolation). `bridgeLayer` and `everyNic` in the VM's file say Apply has put all of this in force: rules applied before 2.17.0 stay as they were until Apply. VXLAN allow-list: `VP-VXLAN`
- Who keeps a firewall in force: `<uuid>-firewall.json` holds what is saved and, beside it, what Apply put in force (`applied`, or `appliedRaw` for rules an older version put in force when the saved ones may be a draft: 2.16.7's `appliedHash` says which), `appliedTo`, `chainsHash` (what `iptables -S` listed, as emptied chains keep their names), `everyNic`, `bridgeLayer`. `firewallSync.restoreFirewalls()` runs first at every start, **before** `applyAllRules` so no forward's ACCEPT goes in with nothing above it, and without asking libvirt. `startFirewallSync()` runs a pass every 15 s for VMs with one in force. The libvirt hook `scripts/virtpilot-firewall-hook.sh` (`/etc/libvirt/hooks/qemu.d/virtpilot-firewall`, root's, installed whole by `install_firewall_hook`) does a VM's at `start begin`, when its taps exist and QEMU doesn't, as at boot libvirt starts VMs before the backend is up. It runs as root, so it runs nothing of the service's: only `nft` and `iptables-restore` on `<uuid>-firewall.boot.{nft,ipt}`, which `writeBootFiles` keeps current. libvirt only finds a new hook when it starts, and the hook must never call back into libvirt or exit non-zero. **An address comes off unattended only on evidence a guest can't forge** (a lease naming another VM's NIC, another VM's fixed address, or none of its networks holding it): never on neighbour entries, agent reports or a MAC no VM has, as a guest can fake all three (a reviewer lifted a VM's own firewall, and a neighbour's, that way), and **never while a forward names it**, which would open the forward. A VM's chain never goes on an address another VM has a lease, an allocation or a jump on. Rules applied before 2.17.0 stay on their one NIC and off the bridge until Apply (`everyNic`, `bridgeLayer`): extending them unattended was measured opening traffic past libvirt and cutting other. Every read of the file that leads to a change happens inside the queue, as passes work around slow libvirt calls. Rebuilds are one `iptables-restore --noflush` transaction and one `nft -f`. An allow default ends in RETURN, not ACCEPT, as the jumps are above libvirt's rules; an explicit allow rule is ACCEPT, which opens what libvirt would refuse for that rule. A macvtap NIC can't be filtered, and the tab says so
- **What is kept for a VM goes with it.** Its delete route has the list, and a new kind of record goes on it in the same commit, with a pass at start for VMs that something else removed (`dropAllocationsOfMissingVms`, `dropReservationsOfMissingVms`, `dropRecordsOfMissingVms`), only for what libvirt says it has no record of. `virsh undefine` comes without `--storage`: with it, a disk that libvirt can't delete has it fail once the VM is gone, and all that is kept for it stayed (measured, 2.18.4). What a VM has outside its own folders is looked at before (`disksElsewhere`) and deleted afterwards, each by itself (`deleteElsewhere`): a volume of a libvirt pool, if no other VM has it or is built on it. Nothing else there is VirtPilot's to delete, so it stays, is named, and never stops the deletion. The UEFI variables stay where another VM has them in the same file (`nvramIsShared`). The record in `vm-metadata.json`, which has the guest's password, stays while a disk of that VM is on record, as somebody may define it again, and goes with it (`deleteLeftDisks`). Before 2.18.4 an address locked with "Lock IP" outlived its VM and was lost to the network, with nothing to show it (QA.md 5.4 has the check: every record there is, read after the last VM has gone). A reservation is a forward's, and goes with the last one, unless somebody locked the address (`locked`), and never while any VM's forward goes to it: with its own VM gone it is that forward's from then on, and no longer a lock. Unattended it goes only if no VM has the NIC (one defined again under another UUID does) and libvirt has the network: without it, its definitions are lost or not back yet. libvirt can keep addresses that aren't on record (`virsh net-update`), and refuses to keep one twice, so ask it first (`parseKeptAddresses`)
- **Whatever changes a libvirt network that exists goes through `changingDefinitions`** (`services/libvirtBridge.ts`), `net-update` too: a definition that is read, edited and saved whole takes back what was changed in between
- **A secret that can't be decrypted right now stays as it is** (another `ENCRYPTION_KEY`: `.env` put back wrongly, or a new installation with an old one's backups). `vmMetaService` and `userSettingsService` change the file's own contents, never what was decrypted from it, and a VM's record that was read has the unread one in `sealedPassword`, which `sealed` puts back wherever the record goes: a copy's own, a backup's manifest. No request is answered with it. A guest is told nothing of a password that isn't known (`buildUserData`), so a copy's keeps the one on its disk. Of one that is known it gets the hash (`lib/sha512crypt.ts`): every cloud-init takes that and none complains about it, no guest's password rules can refuse it, which would cost its user the key and sudo too, and the seed doesn't hold the password
- **The activity log** has every change somebody makes, by the name they know it by. Routes that run commands write their own entry with them (`does` in `routes/vms.ts`); the others have `logged()` (`middleware/logged.ts`) in front, which asks for the name before the work, as a deleted thing has none after. A 400 was never an attempt, and a 409 that asks something isn't over, so neither is filed. A new kind goes in `LOG_TYPES`, and a test fails until `pages/Logs.tsx` has words and a filter for it
- **Firewall files**: one that can't be read is an error, never "no rules". `listFirewallFiles()` returns `{files, unread}`, and nothing of a VM in `unread` may be taken away; after a host restart `restoreFromBootFiles` puts back the copy of what was in force. A field that would have no effect in a rule is refused (`{"port": "22"}` for `portRange` opened every TCP port before 2.18.0)
- **Snapshots** (`services/snapshotService.ts`): with UEFI, or a PCI device in a running VM, a snapshot is of the disks alone, and each starts a new layer on every disk; otherwise it is kept inside the image, with a running guest's memory, and with the VM off qemu-img does it as QEMU's user (`insideSnapshots.ts`), as libvirt does it as root, whom a share trusts with nothing. Never both kinds on one VM. Restoring puts another layer beside the first, so the files are a tree: what may be merged (`foldable`) or deleted (`unread`) is decided in `lib/snapshotChain.ts`, afresh from the images themselves each time (`imageLayers.ts`), never from what an earlier step meant to leave behind, and nothing is deleted unless everything that could read it has been read. What goes is only what was read until just now (`filesOf`, taken before the change and passed on as `were`) or has a name only VirtPilot gives: any other file may be a copy somebody made. libvirt isn't asked to delete or merge: its records name the wrong parent after a delete (measured on 10.0), so they are rewritten instead (`forget`), and with the VM running QEMU itself is asked to drop one inside the image, as libvirt refuses once the disc in the CD drive is another one and crashes once a disk has been taken off (`dropInRunning`, measured on 10.0). Never have `virsh` wait for a block job (`--wait`): it waits for an event, and a libvirt before 12.10 can stop sending any to anybody, so every merge on the host hung for a day (met once in some thousand, 2.18.3). Start the job, read its state from the definition and end it (`goOnBelow`). A disk that a VM loses by going back to a snapshot from before it was added is put on record with the layer its newest data is in (`keepLost`), and whatever is on record keeps what it is built on (`onRecord`, `assertNothingBuiltOn`)
- **A folder can have two paths** (a link, a second mount), so never compare files by path: layers go by name, which has the VM's UUID in it, and everything else by `identityOf` (device and inode). Two storage directories that lead to one folder are refused, but older versions let them be registered
- **A VM that is off can have its memory saved** (`virsh managedsave`, Save in virt-manager, or a host that suspends its VMs at shutdown), and goes on from there on whatever disks it then has. Whatever changes the disks of a VM that is off either refuses (`assertMemoryNotSaved`) or drops the memory with them (`dropSavedMemory`). The definition libvirt keeps with the memory has a cached chain of its own, so after a snapshot of a running VM a plain `virsh start` fails: `goOnFromMemory` hands it over without (`virsh restore --xml`), and the memory is then VirtPilot's to delete
- **A disk file can be another VM's too**, made by hand from one that was kept. `assertNoOtherVm` is asked before one is attached, moved, downloaded or deleted. A definition can also name it by libvirt's pool and volume, as Terraform's provider writes all of them, so disks are compared by what `byPath` (`services/domain.ts`) makes of them: up to 2.18.4 such a VM's weren't seen, and a file went from under it (measured). A copy that takes long asks again right before the original goes (`stillFree`): a VM can have been made from the template meanwhile
- Copying a VM's disks (backup **and** clone) goes through `services/diskCopyService.ts`, which
  picks the best of four tiers and reports which one ran. Never call `qemu-img convert` on a
  running VM's disk directly, and never wrap a copy in a guest fsfreeze (`services/guestAgent.ts`): the freeze must
  only span the *start* of the copy, not its duration. The second tier has the VM write to a passing layer
  (`-vpbk-`, `-vpclone-`), which the next copy, snapshot or start merges if this one was cut short
- Incremental backups are libvirt checkpoints + qemu dirty bitmaps (`services/libvirtBackupService.ts`).
  Checkpoints are named `vpbk-{backupId}`; a checkpoint with no complete backup behind it is swept by
  `reconcileCheckpoints`. Incrementals are qcow2 files backed by `../{parentBackupId}/{filename}` —
  always a *relative* path, so the backup tree stays relocatable. Whatever changes a disk behind QEMU's back
  (a restore, going back to a snapshot, a disk grown while off) ends the chain, and the next one is a full backup
- A restore writes the new disks beside the old ones and then swaps, so a failure leaves the VM as it was. A backup
  holds the VM's UEFI variables too (`services/nvram.ts`): without them a guest installed from an ISO may not find its
  boot loader. While one is read, none of that VM's backups can be deleted, by hand or by age. Which are too old is
  `expiredBackups`: the newest good one of a VM that exists never is, nor what it is built on
- Building a new VM from an existing one (clone, restore-into-a-new-VM) shares
  `services/vmDeriveService.ts`. Anything a host enforces uniqueness on must be re-keyed there:
  name, UUID, MAC addresses, NVRAM path, disk paths, VNC port, and what other tools give a VM (`withoutClaims` in
  `lib/domainEdits.ts`: tap device names, fixed ports, sockets, serial logs, a vsock number, the UUID in its SMBIOS
  table). That last kind goes only where another VM here has it: one restored after its source was deleted gets it all
  back. A guest names itself to DHCP after the
  machine-id on its disk, which copies share, so our networks are told to know VMs by their NICs
  (`dhcp-ignore-clid`, `lib/natNetwork.ts`); a network from before 2.18.0 takes that up when it next starts. Every seed also
  has the guest ask by its NIC (`dhcp-identifier`), which cloud-init passes on in all of the starter set but Arch. A copy that
  doesn't (`asksByMachineId`), as of a VM installed from an ISO, can take its source's address wherever the DHCP server isn't
  known to go by NICs (`tellsCopiesApart`), and the source then loses it (measured): its result says so, with what to run.
  Where there is a user on record, a copy always gets a seed of its own: the whole one, or, when it is to stay what
  its source is, one for its network alone (`NETWORK_ONLY`). A guest knows its NICs by the MAC address, and with no
  seed Debian, Ubuntu 24.04 and Arch come up without a network (measured). It goes where the source had its own, and
  into the first empty drive where there was none. Look at such changes in a guest that has booted, not in its
  definition alone
- **Device passthrough** reads the host straight from sysfs, `lspci`, `lsblk`, `ip` and the journal
  (`services/hostScan.ts`, cached 3 s, what can't change for longer; `force` for whatever a decision hangs on) into `lib/hostFacts.ts`; every decision
  (what is offered, IOMMU groups, why a device is hidden, host readiness, error wording) is pure code in
  `lib/hostDevices.ts`, `lib/hostdevXml.ts`, `lib/passthroughErrors.ts`, tested against snapshots of a real
  server in `lib/__fixtures__`. The kernel's log is searched only on a host without KVM, once, and for the report: it is
  all of it since the host started, and with 126,000 lines in it every refresh of the page took 3.5 s (measured).
  `services/deviceService.ts` does the libvirt side: attach writes the saved config
  first, then tries the running guest (never for a GPU or a multi-device group); a VM's devices are read from its
  own definition, live and saved, so pending and missing devices show. `checkBeforeStart` runs before every start.
  libvirt says a live detach is done after five seconds whether or not the guest has let go, so the definition is
  read again before the page says so.
- **Every VirtPilot start goes through `startDomain` in vmService**: it drops the cached `<backingStore>` from the
  saved definition first (after a disk-only snapshot libvirt keeps it one level deep, and on AppArmor hosts the
  guest's file allowlist then leaves the template out: "Permission denied" on the next boot), then looks for what would
  stop it, storage and passthrough, and says so in words, then translates known libvirt failures. A change for one run
  only (`once`: boot from the CD) is made to the copy it starts with, never to the saved definition. Snapshot changes
  refresh the chain too, for autostart at boot.
- **Root work for passthrough goes through `/usr/local/sbin/virtpilot-passthrough`** (scripts/virtpilot-passthrough.sh,
  installed by install.sh and update.sh with its boot unit), called via `sudo systemd-run --wait --pipe`: the service's
  `ProtectKernelTunables` makes /sys read-only for everything it starts, plain sudo included. The helper refuses a
  mounted disk's controller and the default-route NIC itself. libvirt's `managed='yes'` sets `driver_override` while a
  VM runs, so "kept for VMs" is the helper's config file, never that attribute
- **VXLAN networks** (`lib/vxlan.ts` holds every decision, `services/vxlanService.ts` talks to the host, `networkService` owns the records): an isolated libvirt network owns the bridge `vpbr<ID>` (so it is back before any autostart VM at boot, and runs DHCP), with a kernel device `vpx<ID>` as a port. All of it runs under the service's own CAP_NET_ADMIN: `ip`, `bridge` and `iptables` need no sudo rule, and the kernel loads `vxlan` and `xt_u32` itself even under ProtectKernelModules. An up device listens on UDP on every address whatever `local` says, and takes any frame with its ID from anyone (measured from another machine), so it stays **down with no remote hosts**, and with remote hosts the `VP-VXLAN` allow-list goes in first, per ID via `-m u32`; if the rules can't be applied the tunnel goes down. `applyVxlanNetworks` rebuilds everything at startup and every 30 s, and a bridge's existence is read from sysfs, not libvirt, so a stalled libvirt can't take tunnels down. Devices are never read with `ip -d`: on 24.04 with its HWE kernel it crashes for them (`readVxlanLinks` says why), which older versions took for "there is none" (measured on 7.0). Their ID and port are in their alias, and one from before 2.18.4 gets its alias from what `ip -d` says of it by its name alone, which doesn't crash (`withAlias`). A VM's firewall covers a VXLAN NIC across the bridge only: a jump in FORWARD for its address would sit above libvirt's isolation and let other networks in. A NIC's MTU is the network's, in `<mtu>` for virtio (libvirt refuses it on other models, and it reaches the guest as host_mtu); the default keeps 8 bytes free so a guest can tag twice without the outer packet being fragmented. The bridge has `vlan_filtering` off, so guest tags pass through untouched
- **A VM's NICs** (`readNicsOf`, `withBridgeSources`, `mergeNicDefinitions` in `vmService`): `nic.source` is the bridge, however the NIC is attached, so compare it with `network.bridge`; a libvirt network VirtPilot doesn't know keeps its name. `nic.type` still says how it is attached. On a running VM the list merges both definitions, as plain `domiflist` hides a NIC saved with `--config`. `nic.onlyIn` marks a one-sided NIC, and a MAC on a different network in each is two rows, so never key on MAC alone. virsh needs `--config` or `--live` for a one-sided NIC, as `--persistent` fails: on a saved one after having removed it, on a live one with nothing done. `nic.savedType` is set where the definitions name the type differently, as a running VM says `bridge` or `direct` on a libvirt network in those modes, and virsh looks NICs up by type. A live detach returns before the guest answers. `getVmNics` and `listVmsWithNics` throw if libvirt can't say, as "no NICs" would pass the delete guard, so `getVmInfo` reads no NICs at all (the VM's page asks for them itself), and a NIC read failing can stop nothing that doesn't need one. **Any guard asking "is this VM there, is it running" uses `findVm`** (`services/domain.ts`), which returns null only for what virsh says it has no record of and throws otherwise: a stalled libvirt read as "gone" lets a restore or a disk move through on a running VM's disks. Anything rebuilding a VM takes its NICs from the XML it rewrites (`parseInterfacesFromXml`), never a list read apart from it. A libvirt network VirtPilot doesn't know is translated only where it owns the bridge of an OS bridge's record (`osBridgeOwners`).
- **Reads on a timer share one `virsh` process** (`virshBatch`, `lib/virshBatch.ts`): starting it costs about 40 ms, a command once connected about 3 ms. Measured on libvirt 10.0 and 11.3: a failed command prints only to stderr and virsh goes on, with an exit status that says only how the last one went, so each answer has a marker in front, a null answer means that command failed, and it's for the caller to say what that means. Words go in unquoted and virsh splits them again, so only `isBatchWord` arguments pass. The VM list reads `dominfo` and a running VM's definition (`listVmsRaw`): not `getVmInfo`, which costs about 9 processes a VM. An agent takes a process of its own, as one that hangs has to be given up on, so only those are asked that libvirt says somebody listens for (`agentMayListen`)
- **VMs on their way** (`holdNetworks`, `vmsArriving` in `networkService`): a VM being made, cloned or restored, or a NIC being added, holds its networks until libvirt has heard of it, as `virsh define` is happy with a bridge that has gone. It waits only for a delete of those networks under way, which then wins, so look the networks up after taking it, not before. Not the network queue, or a stalled libvirt would hold up the wizard past the browser's timeout. In memory: a backend restart ends the work too
- **A static pool's addresses** (`addressesInUse`, `refuseIfInUse` in `networkService`): `allocated` in `GET /api/networks/:id` covers what the pool handed out and what it can see in use (`inUse`): the host's own addresses on the bridge, its neighbour table, and guest agents. `ip-allocations.json` changes one at a time (`changeAllocations`) and is replaced whole. Taking one probes it with `arping -D`, which sends from 0.0.0.0 so it needs no address on the bridge, and ARP isn't touched by a guest's firewall. Only a reply naming the address counts, as the other `arping` package reads the same options differently. No arping or a bridge that is down counts as nobody answering. One answered by the gateway's own MAC doesn't count: a router doing proxy ARP answers for the whole subnet. A guest slower than a second to answer, or stopped, can't be seen
- **Managed bridges** (`lib/managedBridge.ts` holds every decision, `services/bridgeService.ts` talks to the host): an isolated libvirt network with no `<ip>` owns `vp<N>`, so it is back before any autostart VM at boot, and libvirt runs no DHCP or DNS on it. libvirt can't own the physical NIC, so `applyBridgeNetworks` puts it back and brings it up at startup, ahead of anything that waits on libvirt, and then on `startNetworkWatch`'s timer (every 30 s, and every few seconds until libvirt has answered, as its bridges can come up after the first pass), with sysfs and one `ip` per NIC while all is in place, and no `virsh`, so libvirt can idle out. It **fails closed**: a NIC with a global address or the host's default route (either family) or another master is left alone and the Networks page says why. An address may still be on its way: once a NIC is a port DHCP can't finish, so one networkd is still `configuring` (`/run/systemd/netif/links/<ifindex>`, readable by the service, unlike the `.network` files) is held off for two and a half minutes, enough for networkd's DHCP client to ask again at about 126 s. `dhcp4: false` with no router advertisements stays `configuring` for ever, so it can't wait longer. Once the host has been seen using a NIC, `nicClaimed` on the record keeps it off while networkd manages it, through a lost address too (networkd drops them on carrier loss). A port that gains an address is let go. networkd also takes a NIC it manages off its master on every reconfigure. `net-define` isn't idempotent (no `<uuid>` in the XML, so libvirt refuses the name second time): `ensureDefinition` asks first. Running VMs' taps follow a rebuilt bridge by its ifindex changing (`reconnectIfRebuilt`, shared with VXLANs), as a restart can fall between two passes. A bridge made before 2.16.3 is plain and live, with VMs on it: the upgrade only defines its libvirt network and sets it to autostart (starting it over a live bridge fails with "File exists" and does no harm), so the swap happens at the next boot, when nothing is running. Its NIC is seen to at once, like any other. Only `vp<N>` counts: an old "public" record can name an OS bridge, and libvirt must never create that. `services/libvirtBridge.ts` is shared with VXLANs: a bridge taken from under libvirt leaves it saying "already active", so a restore stops the network first, after looking again, since at boot `virsh` can wait for libvirt's own autostart. libvirt autostarts networks once per boot (`/run/libvirt/network/autostarted`), so restarting it proves nothing about boot
- **NetworkManager (Ubuntu Desktop) asks for an address on every NIC with a cable in it**, at each start, and takes one that is a port off its master to do so: before 2.18.4 a managed bridge lost its NIC after every restart of the host, for good where a DHCP server answered, and switching networking off and on took the gateway's address off `vp0` (measured, 1.46). `leaveToVirtPilot` (`services/networkManager.ts`) keeps `/etc/NetworkManager/conf.d/virtpilot.conf`, by which it leaves our bridges, VXLAN devices and the NICs on them alone. Once told, it takes the NIC down (within 50 ms), so look at the NIC afresh after that. **What is in that file is cut off from the host's network for good**, `nmcli con up` is refused, and what comes out again loses its master and its addresses at once (all measured). So: only bridges by our names, as an old record can name the host's own; a NIC by its own address and never by its name, as names move when a card is added to a host (`nicSpec` on the record, there before NetworkManager is told); not VMs' taps; and a deleted network's NIC goes only after the network has. What it is doing with a NIC is asked of `nmcli`, as `/run/NetworkManager/devices` lags behind: a NIC that has given up on DHCP is disconnected like one that somebody let go of, and can be the one the host is reached by, so only autoconnect being off, or there being no connection for it, ends a claim. `nmcli device disconnect` refuses to let go of such a one, so what a person is told to run goes by its state (`letGoCommand`). Nor is its word good while it starts, is stopped, or has its networking switched off, as while a laptop sleeps: every card is then unmanaged and without an address (measured), so `networkManagerCanTell` is asked before a NIC that the host may need is taken. Another card under the name of the one the bridge had is left alone until somebody disconnects it. A NIC that has an address because of NetworkManager can be freed (`nmcli device disconnect`), which a refusal says unless it is the only one with a default route
- **At boot libvirt answers nobody until it has tried every autostart VM**, which takes minutes with a device passed
  through or storage that isn't there. So nothing `main()` in `index.ts` waits for before it listens may ask libvirt:
  firewalls, bridges, forwards and tunnels come from their own files and the host. What needs libvirt waits for
  `libvirtAnswers()`, and until then a page is told so within 8 seconds. An autostart VM whose storage was slower than
  the host is started once it is there (`services/lateStart.ts`)
- **Sessions** (`lib/session.ts`) carry a mark of the password they were signed in with, so setting another one signs
  everybody out. One from before 2.18.0 has no mark and counts until `.env` is changed, so whoever upgrades stays signed
  in. Every other token signed with `JWT_SECRET` has a `typ` of its own and passes for no session
- **`uninstall.sh` takes off all that VirtPilot puts on a host, and nothing else.** A new unit, hook, rule or file goes
  in it in the same commit. It never deletes through a mount: volumes inside `/var/lib/virtpilot` stay with all that is
  on them (before 2.18.0 it emptied a mounted backup folder), and it looks at where that folder really is, as it may be
  a link. What a disk that stays is built on stays too. Whatever would stop it halfway is looked for before anything is touched
- **Startup side effect to know about**: `portForwardService.applyAllRules()` strips *every*
  `virtpilot-`-tagged nat PREROUTING rule on boot and re-adds only those in its own
  `port-forwards.json`. Two backends sharing a host but not a `STORAGE_ROOT` will fight over them

## Before every commit — mandatory version bump

Every commit must update all four of these. No exceptions.

1. `packages/frontend/package.json` — bump `"version"`
2. `packages/backend/package.json` — bump `"version"` to match
3. `packages/frontend/src/components/layout/Layout.tsx` — bump the hardcoded version string in the sidebar footer (e.g. `v1.7.0`)
4. `CHANGELOG.md` (repo root, Keep a Changelog format) **and** `packages/frontend/src/data/releaseNotes.ts` (TypeScript array that drives the dashboard About section) — add a new entry to both

## After pushing — publish a GitHub release

The in-dashboard self-upgrade reads the latest release from GitHub Releases. After the version-bump commit lands on `main`, publish a release so existing installs see the update:

```bash
gh release create v<version> --title "v<version>" --notes "$(awk '/^## \['<version>'\]/{flag=1; next} /^## \[/{flag=0} flag' CHANGELOG.md)"
```

The update card's "Release notes" link opens it on GitHub, so the CHANGELOG section for that version is the user-facing copy.

Version increment rules:
- **Patch** (x.x.N) — fixes, tweaks, cosmetic changes
- **Minor** (x.N.0) — meaningful new features or notable UX additions
- **Major** (N.0.0) — breaking changes or major rewrites

## Tests and CI

```bash
npm test                                        # vitest, backend only
npm --workspace @virtpilot/backend run typecheck # typechecks tests too
./scripts/check-versions.sh                      # the four-location version rule
node scripts/check-dashes.mjs                    # no long dashes in user-facing text (--fix rewrites)
node scripts/check-dashes.mjs --dist             # the same for the built frontend, after npm run build
shellcheck bootstrap.sh install.sh update.sh uninstall.sh scripts/*.sh
```

- Tests live beside their subject as `*.test.ts` and cover **pure logic only** —
  validators, XML generation, rule building, schedule arithmetic, chain
  resolution. Anything that shells out to `virsh`/`qemu-img` is proved on real
  hardware via [QA.md](QA.md) instead; mocking libvirt would test the mock.
- **They have to pass without root**, as in CI. A test must not load what makes folders under `/var/lib/virtpilot` as
  it loads (the upload routes do): as root it passes, and leaves the folder behind. What it is about goes in `lib/`.
- `tsconfig.json` excludes `*.test.ts` so tests never reach `dist/`;
  `tsconfig.test.json` is what typechecks them. CI fails if a test file appears
  in the build output.
- **ShellCheck runs at default severity, not `-S warning`.** The bug that had
  `install.sh` executing fragments of its own comments as root was SC2006,
  reported only at "style" — a warning-level gate sails straight past it.
- **No test through a pipe into `grep -q`** in the scripts, which CI checks too. It stops reading at the first match, what
  still writes then fails, and with `pipefail` the test says "not found", now and then. Before 2.18.4 `uninstall.sh`
  left VMs' firewall rules and forwards in force that way, in 251 of 300 tries beside Docker's rules (measured).
  `[[ "$(command)" == *text* ]]` has no such moment.

## Conventions

- British English in UI copy
- No long dashes (— or –) in anything a user reads: UI, server messages, installer and upgrade output,
  README, CHANGELOG, release notes and commit messages (the upgrade window prints the pulled commits'
  subjects, and GitHub shows them on the repo page). A spaced hyphen where a dash would go, a hyphen in ranges, a word
  for a missing value (see packages/frontend/DESIGN.md). Code comments are exempt. Checked in CI.
- camelCase TypeScript throughout
- Tailwind CSS v3 with `darkMode: 'class'` — same CSS variable palette as hostedai-launchpad
- Dark mode stored in `localStorage` key `virtpilotTheme`
- **When a feature requires a new host package**, always update **both** `install.sh` (apt-get install block) and `update.sh` (apt packages section) in the same commit. Use `apt_install`, which waits for apt's lock: Ubuntu runs its own upgrades in the background. The Node.js version is `NODE_MAJOR` in both; replacing it goes with `NEEDRESTART_SUSPEND=1`, or needrestart restarts VirtPilot in the middle of its own upgrade.
