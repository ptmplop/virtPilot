# QA — VirtPilot

A full-system smoke pass against a clean install. Run after every release; record findings, deltas, and version-introduced regressions inline. **The intent is a re-runnable script, not a one-off log.**

## How to use

1. Spin up a fresh Ubuntu 24.04 host. Run `bootstrap.sh` to install the version under test.
2. Set `HOST=<ip>`, `URL=https://$HOST:3001`. Note the password printed by `install.sh`.
3. Get an auth token for API calls:
   ```bash
   TOKEN=$(curl -sk -X POST "$URL/api/auth/login" -H 'Content-Type: application/json' \
     -d "{\"password\":\"$PASS\"}" | jq -r .token)
   ```
4. Walk through the sections below. Tick (✓) what passes, leave a note for what fails. Add new tests as the surface grows; never delete a test — mark it superseded.

Each section ends with a "Cleanup" so the next section starts from a known state. The doc is meant to be runnable as a single sitting (~30 min for a full pass) or piecemeal section-by-section.

## Sections

1. [Smoke test](#1-smoke-test) — service is up, dashboard loads, login works
2. [Storage directories CRUD](#2-storage-directories-crud) — register / edit / delete dirs, validation
3. [Templates](#3-templates) — upload, URL download, rename, delete, multi-dir picker, location column
4. [ISOs](#4-isos) — same shape as templates plus compression handling
5. [VM lifecycle on default storage](#5-vm-lifecycle-on-default-storage) — happy path: create, start, console, delete
6. [VM lifecycle on a non-default storage dir](#6-vm-lifecycle-on-a-non-default-storage-dir) — disks land in chosen dir; control state stays on system root
7. [Move flows](#7-move-flows) — template / ISO / VM disk move; reference guards; cross-fs
8. [Missing-file detection](#8-missing-file-detection) — manual `mv` outside the dashboard surfaces an alert
9. [Backup + restore](#9-backup--restore) — create backup, restore into existing VM, restore lands in correct storage dir
10. [Snapshots](#10-snapshots) — create, revert, delete, snapshot-to-template
11. [Networks](#11-networks) — NAT, bridged, port forwards
12. [Negative tests](#12-negative-tests) — bad inputs, racy edges, refused operations
13. [Self-upgrade](#13-self-upgrade) — in-dashboard update flow
14. [Incremental backups](#14-incremental-backups) — checkpoints, chains, retention, chain-aware delete
15. [Backup consistency mechanism](#15-backup-consistency-mechanism) — which copy tier ran, and the freeze window
16. [Restore into a new VM](#16-restore-into-a-new-vm) — rebuild a whole machine from a backup
17. [Clone](#17-clone) — independent copy of a running or stopped VM
18. [Device passthrough](#18-device-passthrough) — host checks, what is offered, groups, GPU end to end, SR-IOV, keep for VMs
19. [VXLAN networks](#19-vxlan-networks) — IDs, addressing, isolation, MTU, VLANs in the guest, remote hosts, firewall, reboot
20. [Managed bridges](#20-managed-bridges) — back after a reboot, the NIC and when it is refused, upgrade from a plain bridge, repair, delete
21. [SAN and NAS storage](#21-san-and-nas-storage) — iSCSI with multipath, NFS, SMB: in use, gone, back, full, at boot
22. [Host packages](#22-host-packages) — "Upgrade all", and that the host still boots afterwards
23. [Firewall rules](#23-firewall-rules) — every field and default, with real traffic from outside
24. [Uninstall and reinstall](#24-uninstall-and-reinstall) — what goes, what stays, backups used again, a lost password
25. [Activity log](#25-activity-log) — everything done is there, by the name people know it by

---

## 1. Smoke test

```bash
ssh root@$HOST "systemctl is-active virtpilot && curl -sk $URL/health"
```
Expect `active` and `{"ok":true}`.

Open `$URL` in a browser. Bypass cert warning. Login with the install-time password. Dashboard renders without errors. Check the sidebar version footer — should match `package.json`.

`journalctl -u virtpilot -n 50` should show no stack traces.

---

## 2. Storage directories CRUD

### 2.1 Default seeded

Confirm exactly one row exists, marked default for all three purposes:

```bash
ssh root@$HOST "sqlite3 -header -column /var/lib/virtpilot/virtpilot.db \
  'SELECT name, path, purposes, is_default_templates AS t, is_default_isos AS i, is_default_vm_disks AS v FROM storage_dirs'"
```

### 2.2 Add a second dir

On the host:
```bash
ssh root@$HOST "mkdir -p /opt/virtpilot-test && chown virtpilot:virtpilot /opt/virtpilot-test && chmod 0770 /opt/virtpilot-test"
```

In the dashboard → Storage → "Add directory":
- Name: `Test`
- Path: `/opt/virtpilot-test`
- Purposes: tick all three
- Set as default: leave off

Expect: row appears, free/used bar shows the dir's filesystem totals, `Local` retains all three default flags.

### 2.3 Validation

Try each of these; backend should reject with a 400:

| Path | Reason |
|---|---|
| `relative/path` | not absolute |
| `/etc` | system path |
| `/var/lib/virtpilot/cloud-init` | reserved subdir |
| `/var/lib/virtpilot/.uploads` | reserved subdir |
| `/usr/local/virtpilot` | install dir |
| `/nonexistent/path` | does not exist |
| `/etc/passwd` | is a file, not a dir |
| a symbolic link to `Test`'s folder, or a folder inside it | it is in use already, under whatever name |
| a folder under one that qemu's user can't pass through (`chmod 700`) | registered, with a warning that names the folder |

Operator-supplied paths with `$` (e.g. `/opt/foo$bar`) should work — validation accepts them. We test the `$`-in-path bug specifically in [Section 7](#7-move-flows).

### 2.4 Edit + default-shifting

Edit `Test` → tick "Use as default for templates". Expect `Local`'s templates-default flag clears; `Test` becomes the templates default. ISOs / VM-disks defaults stay on `Local`.

### 2.5 Delete

Delete `Test` while empty: succeeds. Re-add it. Upload a template into it (see Section 3). `DELETE /api/storage/dirs/:id`: 409, "still holds 1 template". The page's dialog says that 1 template is left there, and takes the directory off the list (`?keepFiles=true`): the file is still in the folder, and listed again once that is added again. With a VM's disk in it, it is refused either way.

---

## 3. Templates

### 3.1 Upload to default

Templates page → Upload Template. Pick a small qcow2 (build a 100 MB one if needed: `qemu-img create -f qcow2 /tmp/test.qcow2 100M`). Display name: "Test template". Storage dropdown: pre-filled to `Local` (default). Submit.

Expect: appears in the list with location "Local", size ~100 MB. SSH check:
```bash
ssh root@$HOST "ls -la /var/lib/virtpilot/templates/"
```

### 3.2 Upload to non-default

Add `Test` storage dir if not present. Re-upload, picking `Test`. Verify it lands at `/opt/virtpilot-test/templates/`.

### 3.3 URL download

Templates → From URL. Use a known-small cloud image (or a self-hosted file). Pick `Test` as storage. Verify the download progress bar fills, the file lands at `/opt/virtpilot-test/templates/`, and the listing shows it.

Then two at once, large ones: each has its own progress, and both are there after a look at another page, after a reload, and in another browser. Cancel one: the other goes on. One that fails (a file that isn't an image) says so, also when it was the first of the two. The starter set has its card alone, with no second one for the image it is at.

And an upload of a large file: look at another page and come back. It has gone on, the button for another one is off, and Cancel ends it, with nothing left in `/var/lib/virtpilot/.uploads`.

### 3.4 Rename + delete

Click name to inline-rename; verify it persists across reload (`<file>.meta.json` written). Delete; verify file removed from disk.

### 3.5 The starter set

All nine images of "Download starter set" (`packages/frontend/src/data/templateSets.ts`), whenever that list or what a new guest is told (`cloudInitService`) changes, and twice a year anyway:

1. Each distribution still makes security updates for the version on the list. The dates are beside it, and nothing else shows it: links and guests go on working.
2. A VM from each with UEFI and with BIOS, and with Secure Boot and a TPM for all but Alpine and Arch, whose loaders aren't signed: it has an address, its user gets in with the key and with the password alone, `sudo -n id -u` says 0 (`doas -n id -u` on Alpine), name and disk size are as asked for, and Stop shuts it down.
3. `cloud-init status --long` has nothing against what VirtPilot wrote, and `cloud-init status --wait` ends with 0. On Alpine it is 2, over a helper that its image lacks. Before 2.18.4 it was 2 in most of the eight distributions, for the way the password was given. An image that was made before cloud-init 24.2, such as Ubuntu 24.04's from its release day (`.../releases/noble/release-20240423/`), ends with 0 too: that one also warns of a list for `sudo`.
4. Old guests take their password too (Debian 11, and CentOS 7 with BIOS), and so does one with rules for passwords: `libpam-pwquality` with `minlen = 14` and `enforce_for_root`, then clone it with a short password. No guest's `/var/lib/cloud/instance/user-data.txt` and no seed has the password itself, only its hash.
5. Without a password (clear the field in the wizard), on every image: the user gets in with a key and not without one, `/etc/shadow` has `*` for them, neither a hash nor nothing at all, and `cloud-init status --wait` ends as in 3. `echo | su <user> -c id`, as `nobody`, fails: up to 2.18.3 it got in on Rocky, AlmaLinux and Fedora. So do clones of a VM from before: those three store an empty password as a hash, which `echo '<user>:' | sudo chpasswd` makes, as the seed had it done, and not `passwd -d <user>`, which leaves the field empty. Try both, the first with `chage -d 0 <user>` as well, as an empty password that has expired is still one, and a password set by hand in the guest, which a clone keeps. The same on a template made from a VM whose user had a password: that one doesn't work in the new VM.
6. An Alpine 3.21 VM that has an address and lets nobody in, where the host has more virtual CPUs busy than real ones, and whose console ends with a service that is done, isn't VirtPilot's: its OpenRC (0.55.1) never hears of a service that ends before its number has been noted ([upstream](https://github.com/OpenRC/openrc/issues/895), put right in 0.62.6, which 3.22 has). Restart it. In six such guests on four CPUs, 22 of 20,640 starts of a service that does nothing hung, and none of 27,740 in 3.25.

### 3.6 Other images

cloud-init looks for its seed before udev has loaded every driver, so an image finds it only on a bus whose driver is in its kernel or initramfs. That is why the seed is on two (`virsh domblklist`: `sda` on SATA, `sdc` on virtio-scsi, `sdb` for discs).

1. Images that don't see SATA in time: `ubuntu-24.04-minimal-cloudimg-amd64.img` and those for 22.04 and 26.04, `debian-12-genericcloud-amd64.qcow2` and the one for 11, with UEFI and BIOS. Each has an address, its name, and a user who gets in. Before 2.18.4 not one of 22.04, 24.04, 11 and 12 did.
2. One that sees only SATA: in a Rocky VM delete `virtio_scsi.ko*`, run `depmod -a` and `dracut -f` with the driver omitted, and clone it. The clone has a name of its own.
3. And what people use besides: Ubuntu 22.04, CentOS Stream 9 and 10, Rocky 8 and 10, AlmaLinux 10, Debian 12 and 13 `generic` and sid, openSUSE Tumbleweed, Alpine's BIOS image.
4. Nothing else notices the second drive: the VM's page counts one disk, a disc goes into `sdb` and boots from there once, eight disks can be added to a running VM, a snapshot and a backup are made. A clone of a VM from before 2.18.4 has its seed on SATA alone.

---

## 4. ISOs

Same shape as templates: upload (.iso, .iso.gz, .iso.tar.gz), URL download, rename, delete, location column, storage dropdown. Validate that compression decompresses on the server (the gz/tgz cases should land as `.iso` on disk).

```bash
ssh root@$HOST "ls -la /var/lib/virtpilot/isos/ /opt/virtpilot-test/isos/ 2>/dev/null"
```

---

## 5. VM lifecycle on default storage

### 5.1 Create from template

Pick the upload from 3.1. Storage: `Local`. Networks: pick `myNet` (default NAT). Submit. Wait for create to finish.

```bash
ssh root@$HOST "
  ls -la /var/lib/virtpilot/vms/<uuid>/
  sqlite3 /var/lib/virtpilot/virtpilot.db 'SELECT * FROM vm_disk_locations'
"
```

Expect: `disk.qcow2`, `<uuid>-nvram.fd`, `name.txt` in the system root vmDir; vm_disk_locations row pointing at `Local`'s id.

On a host that has only just been installed, make the first six at the same moment instead, through the API: BIOS, UEFI and Secure Boot with a TPM, two of each. Every request ends with 201 within seconds, `pgrep ssh-keygen` finds nothing, and all six guests let the host in with the one key in `/usr/local/virtpilot/.ssh`. That is the only time this can be seen: for a second try on a test server, delete all VMs and then that key.

### 5.2 Start, console, stop

Start the VM. Open the console. Confirm boot proceeds. Stop.

### 5.3 Add an extra disk

VM detail → Disks → Add Disk. 5 GB on `Local`. Verify file appears at `<systemVmDir>/extra-disk-1.qcow2` and a row appears in `vm_disk_locations`.

### 5.4 Delete VM (with storage)

Delete with "remove storage". Verify:
- libvirt no longer knows the VM
- vmDir is gone
- vm_disk_locations rows for that uuid are gone
- cloud-init artefacts gone
- **nothing else of it is left**, wherever there is a record. Give some VMs one of everything first: a port forward, an address locked with Lock IP on one without a forward, a firewall, a backup schedule, a fixed address on an OS bridge, a snapshot, a TPM. With the last VM deleted: `[]` in `port-forwards.json`, `dhcp-reservations.json`, `ip-allocations.json`, `seen-addresses.json` and `vm-metadata.json`, `{}` in `backup-schedules.json`, no `<host>` in `virsh net-dumpxml`, no `VP-IN-` or `vp-in-` chain, no `virtpilot-` rule, nothing in `swtpm`, `qemu/nvram`, `qemu/save`, `qemu/snapshot` and `qemu/checkpoint` under `/var/lib/libvirt`. Its log and its AppArmor profile are libvirt's, which leaves both
- its entry in Logs is a success, and has no error and nothing to be removed by hand in it
- a VM taken away with `virsh undefine` is still in `vm-metadata.json`, also after a restart, until its disk is deleted on the Storage page. One with no disk on record goes at the next start (put an entry with a made-up UUID in the file)

### 5.5 VMs made with other tools

What VirtPilot may not open itself, libvirt can. Make five with `virsh define`, each with two qcow2 disks and a guest that boots, its files off like this:

| Files | Owner and mode while it is off |
|---|---|
| BIOS, `/var/lib/libvirt/images` | `root:root 0600`, as virt-manager and `virt-install` leave them |
| UEFI, the same | the same |
| BIOS, `/srv/x` | somebody else's, `0644` |
| BIOS, `/srv/x` | somebody else's, `0600` |
| BIOS, `/home/x`, with an ISO in `/tmp/x` | somebody else's, `0600` |

1. Each one's page says nothing is wrong with its disks, off and running, and it starts. 2.18.0 to 2.18.2 refused all but the third.
2. Snapshots, off: taken, gone back to (what came after is gone), deleted. Then the same running, with memory. The UEFI one is refused with a word on cloning it, as VirtPilot can't make a file in that folder.
3. Off: growing a disk, a full backup (verify it), a restore into a new VM, a clone. They work for root's disks and are refused in words for those of somebody else that are closed; `0644` ones can be backed up and cloned.
4. Somebody else's files are still theirs after all of it (`stat -c %U:%a`). Root's are `libvirt-qemu`'s after the first of 2 or 3, with a `chown` in Logs.
5. `virsh start` still works at the end, and deleting the VM leaves its files and names them, unless a pool of libvirt's has them.
6. A template, and a disk kept from a VM, with an overlay on them that is root's alone or under `/home`: deleting either is refused naming that VM.
7. A VM of VirtPilot's with a snapshot, a backup and a kept disk, given one more disk under `/home` with `virsh attach-disk`: it starts, the snapshot and the kept disk can be deleted, and the backup restored over it, leaving that disk as it is.
8. The tool itself: `virt-install --import` with a guest that boots, plain and with `--boot uefi`, and one with `--disk size=3 --cdrom`, whose disk it makes (`root:root 0600` once off). All of 1 to 3, an incremental backup, a firewall, other resources, a restart. Deleted with its storage the disk goes, as `virt-install` has made a pool of that folder, and the ISO stays. On the one with `--cdrom`, Attach ISO uses the drive it has (`sda`), ejecting leaves that empty, and "Boot once from ISO" is offered and boots from it. The others have no CD drive, and say so. Up to 2.18.3 Attach ISO only ever asked for `sdb`.
9. A BIOS VM whose qcow2 disk is no file: `<disk type='volume'>` in a pool of libvirt's (AppArmor needs a rule for the pool's folder in `/etc/apparmor.d/local/abstractions/libvirt-qemu`, or libvirt itself can't start it a second time), and `<disk type='block'>` on an LVM volume. The Disks tab says which volume and how big, off and running. Snapshots off and running, back to each (a pattern written with `qemu-io` tells), and deleted. Backups, clones and growing it are refused, saying what the disk is. Deleted with its storage, the pool's volume goes and the LVM volume stays.
10. A disc that is missing, with `startupPolicy='optional'` in its `<source>`: the page says that the VM starts without it, and it does. With `requisite` it is refused.
11. Deleted with its storage, a VM that has disks outside VirtPilot's folders:
    - what one of libvirt's pools has goes, given as a file or as `type='volume'`. What is in none, a device of the host's too, stays and is named in the answer and in Logs. All of it in one VM: each as by itself.
    - a disk in a pool that can't be deleted (`chattr +i`) on a VM with one of everything in 5.4: 200, the VM and all of that are gone, and the answer names the disk with libvirt's reason. Up to 2.18.4 it said 500, and only the VM was gone.
    - a UEFI VM with its disk in a folder that VirtPilot may write to, two snapshots, and gone back to the first: the files they made go, those it isn't on right now too, and then the disk as above. A disk detached since stays, with the file its newest data is in, and so do both of a disk that the VM has with `--live` only. A copy that somebody made of one of those files (`<uuid>-vda-one.before-upgrade.qcow2`) stays and is named.
    - an image that two other VMs are built on: the VM goes, and the image stays, named with both. Either of those two goes without it, and the last one's answer names it, as nobody needs it any more.
    - a disk that two VMs have: one in no pool, a device of the host's, one on a server (`type='network'`), and a pool's volume, by `type='volume'` in both and in one of them by its path. The first VM's answer names the disk and the other VM, and the volume goes with the second one. Up to 2.18.4 the first one took it along. With a snapshot of one of the two, the file that started goes with that one.
    - `<nvram>` of two VMs on one file, in either of its forms (`<nvram>path</nvram>`, `<nvram type='file'><source file='path'/></nvram>`), with the storage and without: it stays for the other VM, and goes with that.
    - a file in the VM's own folder that the service user can't delete (in a folder of root's there): the VM goes, and the answer names it with the reason. One that it can goes without a word.
    - an ISO of VirtPilot's as a hard disk, with a pool of libvirt's on that folder, and a disc that is in another VM's drive: both stay. So does what VirtPilot doesn't know to be the VM's: a file in `vms/<uuid>` of another storage folder that isn't on record, what is under an external snapshot made with `virsh`, a disk attached with `--live` only, or one the running VM has in place of the one it is saved with. Each is named, and so is one whose folder isn't there at the time.
    - on the page, the message about what was left is still there after a minute, its path can be marked and copied, and its button closes it, by mouse and by keyboard. So with the warnings of a clone and of a restore.

12. **A VM as Terraform's libvirt provider makes it:** i440FX, no CPU model, SPICE, its disk given by pool and volume and built on a base volume, its seed in a drive on IDE, and one like it with its disk in a file. Started, snapshots running and off, back to each, a disk and a NIC added while it runs and taken off, a firewall, Attach ISO in the drive on IDE, "Boot once from ISO", other resources. The one in a file is backed up, restored as new and cloned, and both copies run beside it; for the volume that is refused in words. Deleted with its storage the volume goes, the base volume is named, and the seed stays.
13. **Copies of a VM with something that only one on a host can have:** a tap device by a name of its own, a fixed WebSocket port, a display or a serial port on a socket, a serial port on TCP, a serial log, a number on vsock, its UUID in `<sysinfo>`, `<genid>` and `<title>`, and its UEFI variables in each form of `<nvram>`. A clone of each runs beside its source, without it, and the result says so where somebody can miss it. Deleted, and made from its backup twice: the first has it all back with nothing to say, the second is a copy like any other, and both run.

### 5.6 More VMs than Linux has room for by itself

Every running VM takes 1024 of `fs.aio-max-nr`, however many disks it has, and Linux sets that to 65536.

1. After an install, and after an upgrade from 2.18.3 or older, `sysctl fs.aio-max-nr` says 1048576 and `/etc/sysctl.d/00-virtpilot.conf` has it. Set higher beforehand, it stays, and there is no such file.
2. Make 100 small VMs (one CPU, 512 MB) and start them all. Each one runs and has an address, and `fs.aio-nr` has grown by 1024 for each. The VMs page and the dashboard with all of them answer about as fast as before. 2.18.3 stopped at 64: "failed to create linux AIO context".
3. `sudo sysctl -w fs.aio-max-nr=$(cat /proc/sys/fs/aio-nr)`, and start one more: 409, with the command that raises it. Run that, and the VM starts.
4. The uninstaller takes the file away.

### 5.7 On a LAN with a DHCP server that answers at once

A bridge on the host with a `dnsmasq` of its own on it does for a LAN: `--no-ping`, as it otherwise waits three seconds before its first answer and hides all of this, masquerading for a way out (Arch starts its SSH server only once it has the time from the internet), and a DNS server in what it hands out (Ubuntu 26.04 otherwise waits two minutes for one at every start, as it does anywhere). Register it as an OS bridge, once with fixed addresses and once with DHCP.

1. A VM of every starter template on each: it answers at its address within 90 seconds (Ubuntu 26.04 in about 35), its card is `eth0`, and it has no other address. The server (`--log-dhcp`) has never heard of a VM with a fixed address, and of Ubuntu 26.04 without one only under its name: its boot image asks for nothing. The same on a NAT network, with the address locked before the first start. Up to 2.18.3, Ubuntu 26.04 mostly took between 74 and 165 seconds, and 3 of 6 VMs with a fixed address came up at one from the DHCP server, until they were restarted.
2. Ubuntu's releases on either side, 25.10 and 26.10, the same: what an LTS will do comes there first. Then 26.04 with two NICs in either order, with BIOS, with an `e1000e`; restarted twice; cloned with "own identity" on and off, and restored as a new VM; and clones of a VM with NICs of two models, and of one whose first NIC was taken out and another put in, as its NICs are then listed in another order than they have on the bus. `ip -br a` has `eth0` and `eth1` with the MAC addresses in the Network tab's order, `cloud-init status --long` says nothing about `rename` after the first start, and the copy's definition has the one entry for it that its source has (`virsh dumpxml --inactive`, `zzzz-virtpilot=`). After a restart Ubuntu itself can complain that a rename failed: its udev and cloud-init give a card the same name at the same moment, in any version of VirtPilot. The names are right all the same.
3. What nothing in the guest is set up for has a network all the same, as without VirtPilot. Add a NIC to a 26.04 VM and restart it: the new one has an address from the DHCP server, after `netplan apply` too. Switch cloud-init off in one (`touch /etc/cloud/cloud-init.disabled`) and clone it with "own identity" off: the clone has an address, though its settings name the source's MAC address. Both again with the source's boot image made anew (`update-initramfs -u`).
4. A template whose guest has cloud-init switched off and settings of its own for `enp1s0`: Ubuntu 26.04 with netplan and with a file for networkd, Ubuntu 24.04, Debian 13, Rocky 10 with NetworkManager. A VM from it has an address, one only, and its card is still `enp1s0`.
5. The LAN's answers come just as the boot image ends, which is the worst moment: two dozen new 26.04 VMs, and right after each start `tc qdisc add dev <tap> root netem delay <ms>ms`, from 0 to 1400 over them all. Every one is there in about a minute, and has asked for its address once. One that takes two and a half, with `multipathd.service: State 'stop-sigterm' timed out` in its journal, has met a fault of Ubuntu's own (once in some 400 starts, multipath-tools 0.14.3).

---

## 6. VM lifecycle on a non-default storage dir

### 6.1 Create

Same as 5.1 but pick `Test` as the storage. Verify:
- Disk lives at `/opt/virtpilot-test/vms/<uuid>/disk.qcow2`
- NVRAM + `name.txt` live at `/var/lib/virtpilot/vms/<uuid>/`
- Cloud-init seed at `/var/lib/virtpilot/cloud-init/<uuid>-seed.iso`
- Domain XML references the absolute disk path under `/opt/virtpilot-test/...`

### 6.2 Boot

Start VM. Confirms libvirt-qemu can read from the non-default mount.

### 6.3 Add disk on a third dir

Register a third storage dir with vmDisks purpose. Add an extra disk on it. The VM now has its primary on `Test`, an extra on the third dir, and control state on `Local`. All three should be readable + the VM starts.

---

## 7. Move flows

### 7.1 Move template

Upload a template to `Local`. From the Templates row, click the move icon. Pick `Test`. Confirm:
- File is moved on disk
- Listing shows the new location
- `.meta.json` followed it

### 7.2 Move template — refused when in use

Create a VM from the template. Try to move it: backend returns 409 listing the affected VM. Toast surfaces the error.

### 7.3 Move ISO

Upload an ISO. Move from `Local` to `Test`. Verify file move + meta move.

### 7.4 Move ISO — refused when attached as CDROM

Attach the ISO to a VM as a CDROM. Try to move: 409 with VM name. Detach, retry: succeeds.

### 7.5 Move VM disk — three-phase commit

Stop the VM. Storage page → VM Disks → Move icon. Pick a different vmDisks dir. Verify:
- File moves
- `vm_disk_locations` row updates
- Domain XML updates: `virsh dumpxml <uuid> | grep "<source file"` shows the new path
- VM starts cleanly from the new location

### 7.6 Move VM disk — refused when running

VM running → move icon disabled or backend returns 409.

### 7.7 Path with `$`

Register a storage dir with `$` in the name (e.g. `/mnt/has$dollar`). Move a template into it. Move a VM disk into it. The `$` regression test for `replaceDiskSource`.

```bash
ssh root@$HOST "mkdir -p /mnt/has\\\$dollar && chown virtpilot:virtpilot /mnt/has\\\$dollar"
```

Expected: domain XML correctly references `/mnt/has$dollar/vms/<uuid>/disk.qcow2`. VM starts.

### 7.8 Cross-filesystem move

If a separate mount is available (e.g., a second disk, or `mount --bind` a tmpfs to simulate), register it as a storage dir, then move a template / VM disk into it. The move uses `copyFile + unlink` because `rename` fails with EXDEV. Verify file ends up at the destination, source is gone.

---

## 8. Missing-file detection

### 8.1 VM disk vanishes

Stop a VM. As root, manually `mv` its disk file out of the storage dir:

```bash
ssh root@$HOST "mv /opt/virtpilot-test/vms/<uuid>/disk.qcow2 /tmp/"
```

Refresh the VM detail page. Under the disk's row: "The file … is missing. The VM can't start until it is back."

Try to start the VM. Refused with the same words, before libvirt is asked. The same with the disk there and its template gone.

### 8.2 Restore the file

`mv` it back. Refresh: the row's problem goes, and the VM starts.

### 8.3 ISO vanishes

VM with ISO attached → manually delete the ISO file. The drive's row says so, "or ejected" included, and a start is refused. Eject it: the VM starts.

---

## 9. Backup + restore

### 9.1 Create backup

VM detail → Backups → Create Backup. Wait for completion.

```bash
ssh root@$HOST "ls -la /var/lib/virtpilot/backups/<uuid>/"
```

Verify: `<id>/disk.qcow2`, `<id>/manifest.json`, `<id>/.complete`.

### 9.2 Restore into existing VM

Restore the backup into the same VM. Verify:
- Backup files copied to the storage dir the VM's disk lives in (NOT blindly to `/var/lib/virtpilot/vms/`)
- `vm_disk_locations` row matches
- VM still starts after restore

This validates the v2.3 backup-restore-on-non-default fix.

### 9.3 Restore on a non-default-dir VM

Restore a VM whose disks live on `Test`. Files must land at `/opt/virtpilot-test/vms/<uuid>/`.

---

## 10. Snapshots

With a UEFI VM (a layer on every disk per snapshot) and a BIOS VM (inside the image, with the guest's memory), running and off:

1. Write a note in the guest, take a snapshot, change the note, revert: it is as it was. The BIOS VM taken while it ran goes on without booting.
2. Two or three snapshots, back to the first, then delete them in any order: nothing lost, and at the end one file a disk (`virsh domblklist`), with no `-<target>-` file left in the VM's folder.
3. Delete one and use its name again. Before 2.18.0 that destroyed the disk.
4. Add a disk after a snapshot, write to it, take another snapshot, write again, and go back to the first: it says that the disk is not attached any more and which file it is in, and attached again it holds what was written last.
5. BIOS, running: put a disc in, take it out, or detach a disk, and then delete a snapshot from before that. libvirt 10.0 refuses the first two and crashes on the last, so QEMU is asked instead: `systemctl show libvirtd -p NRestarts` stays as it was.
6. A merge that fails (`chattr +i` on the lower file): the snapshot is deleted, the answer says that its space isn't free yet, and the next snapshot or backup makes up for it.
7. Snapshot-to-template (writes a new template into the chosen storage dir), running and off. A VM made from it boots and holds what the snapshot did.
8. `virsh managedsave` the VM, the UEFI one with a snapshot taken while it ran. Its page says so. Start goes on from there (same `/proc/sys/kernel/random/boot_id`) and leaves nothing in `/var/lib/libvirt/qemu/save`. Save it again: a snapshot, a move, growing a disk and a new name are refused in words, and going back to a snapshot or restoring a backup drops the memory.
9. Detach a disk and give its file to another VM with `virsh attach-disk`: attaching, moving, downloading and deleting it are refused naming that VM, and so is deleting the first VM with its disks.
10. A disc in a CD drive on USB (`virsh edit`, `bus='usb'`), which QEMU takes only with a disc in it: take a snapshot with the VM off, and on BIOS one while it runs, and move the ISO away. Back to the first: it runs, its drive is empty and on SATA (`virsh domblklist`, `virsh dumpxml`), and VirtPilot says it is empty. To the one with the memory: refused, naming the file, and the VM runs on. With the file there again, back to each: the disc is in its drive on USB. Another disc into it while the VM runs (API, `target`) is refused in words. Eject it while the VM runs: the drive goes from the running VM, and after a stop and a start it is there, empty and on SATA, and Attach ISO takes it. Eject one while the VM is off, and attach another before any start. Up to 2.18.3 the first was refused, and after the second the VM didn't start until it had a disc again: make such a one with `virsh change-media <vm> sdd --eject --config`, and it starts, and so does a clone of it. Save the memory with the disc in (`virsh managedsave`), eject it, and start: the guest goes on with the disc, and another one is refused in words until its next start. Delete the snapshots after that, one while the VM runs and one while it is off.
11. A libvirt that sends no events any more, which one before 12.10 gets into by chance (once in some thousand merges on bp7) and out of when its last listener goes: `virsh blockcommit <vm> vda --active --pivot --wait` hangs with the job at 100 %. Left running, `virsh event --all --loop` keeps it that way. Snapshots, backups and clones of running VMs work all the same. Up to 2.18.3 every one of them that merged something hung, for up to a day.
12. A merge with something in its way, on a running VM with UEFI. One that nobody ends, as when VirtPilot is stopped in the middle: with a snapshot taken, `virsh blockcommit <vm> vda --active --top <layer> --base <file under it>`, and `<mirror ... ready='yes'>` stays in its definition. Grow the disk, take a snapshot, back it up, clone it, delete the snapshot, each with such a job left: all go through, the job has gone, and the guest's files are as they were. And a libvirt that is busy when one is to end: as soon as that `ready='yes'` is there, `kill -STOP` the VM's QEMU, run `virsh domstats --block <vm>`, and `kill -CONT` it after 34 seconds. libvirt turns VirtPilot away ("cannot acquire state change lock" in Logs), is asked again, and the layer is merged.

---

## 11. Networks

NAT network exists by default (`myNet`). Create a bridged network if a free NIC is available. Add port forwards. Verify iptables rules land:

```bash
ssh root@$HOST "iptables -t nat -L PREROUTING -n; iptables -L FORWARD -n | head"
```

Delete a port forward; verify rules torn down.

Delete a NAT network with a VM on it, running or stopped: the dialog names the VMs and Delete waits, and the API says 409 naming them. Add a NIC on another NAT network to a VM while its delete dialog is open: the dialog notices within 5 seconds, and frees Delete again when the NIC goes. With no VM on it: the network, its bridge and its firewall rules go. A DHCP OS bridge's record deletes with VMs on it, and they keep running; one with a static pool is refused while addresses are allocated.

A VM attached with `virsh attach-interface <vm> network virtpilot-<id> --config` counts as connected, and its Network tab can remove the NIC.

A port forward on a NAT NIC, then remove the NIC: the DNAT rule (`iptables -t nat -S PREROUTING`), the record, the host port and the locked address (`virsh net-dumpxml`) all go. Remove a NIC with `virsh detach-interface` instead, leaving its forward stranded as older versions did: deleting the network clears it, rule and all.

**Lock IP** on a VM without a forward: `virsh net-dumpxml` has a `<host>` for it, and the row offers Unlock. Add a forward: no Unlock, and the API's is a 409. Delete the forward: still locked, all of it without a reload of the page. Unlock: the `<host>` has gone, the VM still answers. Lock it again and delete the VM: the `<host>` has gone, so the address can go to another VM once its lease is over, within the hour. Lock one more and `virsh undefine` its VM: gone after `systemctl restart virtpilot`, unless a forward names it, which the network's page shows. Before 2.18.4 a deleted VM's locked address stayed taken for good.

The same where another tool had a hand in it:
1. `virsh net-update <net> add ip-dhcp-host "<host mac='..' ip='..'/>" --live --config` for a VM's NIC: Lock IP takes that address up, Unlock gives it back. A forward goes to the address that is kept. Before 2.18.4 libvirt refused both. The same for MACs that no VM has, on the lowest free addresses: a forward for a stopped VM gets another one.
2. Lock an address, `virsh undefine` the VM and define it again under another UUID with the same MAC: still locked after `systemctl restart virtpilot`. Lock IP there makes the record its own, and deleting it frees the address.
3. A second VM with the first one's MAC and a forward for it: deleting the first leaves the address, which then goes with that forward.
4. Lock one, save the XML of its VM and its network, undefine both and restart VirtPilot: both records stay. With the two defined again the VM has the address it had.
5. The first start after 2.17.0, a few times, with a wrapper for `virsh` in `/usr/local/bin` that waits two seconds before each `net-define`, as chance alone doesn't show this one: `virsh net-define` without `dhcp-ignore-clid` and with a `<host>` of a VM that is gone, on record in `dhcp-reservations.json`. The option is there afterwards and the `<host>` isn't, every time: two passes change that definition at the same moment.

A wrong `ENCRYPTION_KEY`, as after `.env` was put back wrongly, or on a new installation with an old one's backup folder. Keep a copy of `.env`, back up a VM, change the key and restart VirtPilot:
1. Revealing or copying a password says why it can't be shown. The journal says so once.
2. Rename a VM, delete another, add a NIC to a third and take it off, back one up. Clone an Alpine, a Debian and an Ubuntu VM, and restore the backup as a new VM: each says that the guest keeps its password, and in `/etc/shadow` in the guest it is the old one. Before 2.18.4 nothing was shown and no reason given, the journal had a warning for every VM at every look, the copies had no password on record and their cloud-init ended with an error, and the VM whose NIC changed lost its own.
3. With the right key back, every password is shown, those of the copies and of the VM in the backup made meanwhile too. Before 2.18.4 all were empty.

A new network over the range of one that isn't running: `virsh net-destroy default`, then create one on its range: refused, naming it, as both would start with the host. With `virsh net-autostart default --disable` too it is made. Before 2.18.3 it always was, and one of the two didn't come back from the next restart.

A tunnel (`ip link add wg0 type wireguard`, `10.77.0.2/32` on it, `ip route add 10.77.0.0/16 dev wg0`): a NAT network on `10.77.5.0/24` is made and its VMs get out, `10.77.0.0/16` and `10.77.0.0/24` are refused, the second because the host's own address is in it.

The NAT and bridge table fits at 1024 px with the sidebar open (`scrollWidth` of the table against its box, 702 px): a static pool of 65024, a 15-character gateway, a 15-character NIC name with no link (`enx00e04c680001`, how a USB NIC is called), a long network name. Delete is in view on every row. For the VXLAN table, see section 19.

---

## 12. Negative tests

| Test | Expected |
|---|---|
| Login with wrong password | 401, no token |
| API call without bearer | 401 |
| Create VM with same name twice | 409 |
| Delete the seeded `Local` storage dir while it holds VMs | 400 with disk count |
| Move template to a dir not flagged for templates | 400 |
| Path containing `..` in storage dir registration | 400 |
| Upload template with `../../etc/cron.d/x` filename | rejected by FILENAME_RE |
| Stop the libvirt service (and its sockets) then refresh VM list | "The virtual machines can't be shown right now", why, and Try again. Never an empty list |
| Make `networks.json` unreadable (`echo x >`), open Networks, then create a network | The page says it can't be read; the create is refused, and the file is as it was |
| Stop VirtPilot, write garbage over `virtpilot.db`, start it | VMs, networks, logs and firewalls work. Storage, Templates and Backups name the file and say what to do. With it moved away and another start they work again, with `Local` alone and every disk on it listed, and those on another directory once it has been added again. A folder there of a VM this host doesn't know isn't listed |
| A port forward for a host port the host listens on, 22 and 3001 included | 409 naming the service. **Try it with a listener on 5998, never on 22**: before 2.18.0 it was accepted and SSH was gone |
| `{"port": "22"}` instead of `portRange` in a firewall rule | 400 naming the field |

---

## 13. Self-upgrade

Optional — only run when there's a newer release tag.

Dashboard → Updates → VirtPilot's row. Initiate. Verify:
- **In a real browser.** curl isn't sent compressed answers unless asked (`--compressed`), and it was in those that nothing arrived before the end
- `update.sh` runs, in `virtpilot-update.service` (`systemctl status`), not under `virtpilot.service`
- The first line of output is there within seconds
- The window says "Waiting for the server…" over the restart and then goes on from where it was, first line included
- Reload the page in the middle, or stop the backend: the upgrade goes on, and Logs says how it ended
- New version shows in the sidebar footer
- VMs are unaffected (`ps -o lstart` of a QEMU is what it was)
- With two-factor on, it asks for a code first
- A host with Node.js 20 is on 24 afterwards, with one restart of the service, at the end. With `deb.nodesource.com` out of reach (`/etc/hosts`) it stays on 20, says so, and the upgrade completes

Then upgrades that fail, each on a host with VMs: `registry.npmjs.org` out of reach; `systemctl kill virtpilot-update` while it builds, and again once it has built; the host restarted in the middle.
- The window and Logs say that it failed, and the version before it runs on, **also after `systemctl restart virtpilot`**
- Where the new version is in place, the dashboard says that its upgrade isn't finished, and **Finish upgrade** finishes it
- `update.sh` again does all of it, and once more says "Already up to date"
- `update.sh` twice at once: the second is refused
- `git config --system --get-all safe.directory` names the install folder once, however many upgrades there have been

From 2.7.1 or older, with `/boot/initrd.img-*` without drivers: a minute after the new version runs, the image has them again, and the card offers **Finish upgrade**.

---

## 14. Incremental backups

Requires a **running** VM on a host where `virsh domcapabilities | grep "<backup"`
reports `supported='yes'`.

### 14.1 First full records a checkpoint

```bash
curl -sk -X POST "$URL/api/backups/$VM" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"kind":"full"}' | jq '.backup | {id,kind,method,consistency}'
ssh root@$HOST "virsh checkpoint-list $VM --name"
```
Expect `kind: "full"`, `method: "libvirt-backup"`, and one `vpbk-<backup-id>` checkpoint.

### 14.2 Incremental is genuinely a delta

Write a known file inside the guest, then:
```bash
curl -sk -X POST "$URL/api/backups/$VM" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"kind":"incremental"}' | jq '.backup | {id,kind,parentBackupId}'
ssh root@$HOST "du -sh /var/lib/virtpilot/backups/$VM/*/"
```
The incremental directory must be **dramatically smaller** than the full. Confirm
the backing pointer is relative:
```bash
ssh root@$HOST "qemu-img info /var/lib/virtpilot/backups/$VM/<inc-id>/disk.qcow2 | grep -i backing"
```
Expect `backing file: ../<full-id>/disk.qcow2`.

### 14.3 Chain restores as one image

Restore the incremental into a new VM (Section 16) and confirm the file written
in 14.2 is present in the guest, *and* that files written before the full backup
are still there. This is the test that proves the chain is being read end to end
rather than the delta alone.

### 14.4 Incremental with no parent falls back to full

Delete every backup for a VM, then ask for an incremental. Expect `kind: "full"`
and a `notes` entry explaining the fallback. The API must return 200 — a schedule
must never skip a run.

### 14.5 Incremental against a stopped VM falls back to full

Stop the VM, request `kind=incremental`. Expect `kind: "full"`,
`method: "offline-convert"`, and a note naming the reason.

### 14.6 Deleting a parent is refused

```bash
curl -sk -X DELETE "$URL/api/backups/$VM/<full-id>" -H "Authorization: Bearer $TOKEN" -w '\n%{http_code}\n'
```
Expect **409** and `requiresCascade: true`. Then:
```bash
curl -sk -X DELETE "$URL/api/backups/$VM/<full-id>?cascade=true" -H "Authorization: Bearer $TOKEN"
```
Expect 200, and both the full and its incrementals gone from disk.

### 14.7 Retention keeps a parent alive

Set a 1-day retention, backdate the full backup's `createdAt` in its manifest,
leave the incremental recent, and trigger retention (create another backup).
The expired full must **survive**, because the incremental still needs it.

### 14.8 Chain-broken detection

Manually `rm -rf` a full backup's directory, then list backups. Its incrementals
must come back with `chainBroken: true`, the UI must say "Chain broken",
and Restore must be disabled. Attempting a restore via the API must be refused
with 409 and a message about the missing backup, **not** produce a corrupt disk.

### 14.9 Stale checkpoint sweep

Delete a backup directory by hand, then take a new backup. The orphaned
`vpbk-` checkpoint must be gone from `virsh checkpoint-list`.

### Cleanup

Delete all test backups; confirm `virsh checkpoint-list $VM --name` is empty.

---

## 15. Backup consistency mechanism

### 15.1 Guest agent present → app-consistent, short freeze

With `qemu-guest-agent` running in the guest, start a backup of a large disk and
watch the guest's I/O. The freeze must last **under a second**, not the duration
of the copy. Verify with a clock loop inside the guest:
```bash
# in the guest, while the backup runs
while true; do date +%s.%N >> /tmp/tick; sleep 0.1; done
```
No gap longer than ~1s. The backup's `consistency` must be `app-consistent`.

**Regression guard:** before 2.7 this gap was the entire copy duration.

### 15.2 No guest agent → crash-consistent, still no stall

Stop `qemu-guest-agent` in the guest and repeat. Expect
`consistency: "crash-consistent"`, `method: "libvirt-backup"`, and a note saying
the guest agent was unavailable. The guest must still not stall.

### 15.3 Offline backup

Stop the VM, back it up. Expect `method: "offline-convert"`,
`consistency: "offline"`.

### 15.4 Compression

Enable compression in Settings, take a full backup of a running VM. The image
must be measurably smaller than uncompressed, and `qemu-img info` should not
error. Incrementals are never compressed by design — confirm an incremental
taken with compression on still restores.

---

### 15.5 The other tiers

`libvirt-backup` works on every Ubuntu 24.04 host, so the two below it only run if it is made to fail: put a
`virsh` in front of the real one that fails `backup-begin`, and then `snapshot-create-as` too. Expect
`snapshot-convert` with the VM's layer merged back afterwards (`virsh domblklist` shows `disk.qcow2` again, no
`-vpbk-` file left), then `direct-convert` with a note. Restart the backend in the middle of the second tier: the
next copy, snapshot or start merges what it left.

---

## 16. Restore into a new VM

### 16.1 Happy path

```bash
curl -sk -X POST "$URL/api/backups/$VM/<backup-id>/restore-as-new" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"restored-01","start":true}' | jq
```
Verify:
- New VM appears with a **different UUID** and **different MAC addresses**
  (`virsh domiflist` on both).
- Disks land under the chosen storage dir, `vm_disk_locations` has rows.
- A UEFI source produces its own `<uuid>-nvram.fd` — not the original's path
  (`virsh dumpxml restored-01 | grep nvram`).
- VNC port does not clash: both VMs run simultaneously.
- The guest boots with `restored-01` as its hostname (cloud-init re-ran because
  instance-id changed).

### 16.2 Source VM deleted

Delete the original VM entirely, then restore-as-new from its orphaned backup.
Must succeed — this is the whole point of the feature.

### 16.3 Static-IP network allocates a fresh address

With the source on a static bridge network, the restored VM must get a
**different** free IP, recorded in `ip-allocations.json`, and the response must
carry a warning naming both addresses.

### 16.4 Name collision

Restore-as-new using an existing VM's name. Expect **409**, and no orphaned
disks left behind (`ls` the storage dir).

### 16.5 Rollback on failure

Force a failure mid-provision (e.g. fill the storage dir, or point at a
storage dir the service cannot write). Expect no leftover disks, no leftover IP
allocation, no half-defined domain.

---

## 17. Clone

### 17.1 Clone a stopped VM

Expect `method: offline-convert` behaviour, a fully independent disk
(`qemu-img info` on the clone shows **no backing file** pointing at the source),
new UUID/MACs/NVRAM, and both VMs bootable at once.

### 17.2 Clone a running VM

The source must stay running throughout and must not stall (same clock-loop
check as 15.1). Response `consistency` is `app-consistent` with a guest agent,
`crash-consistent` without.

### 17.3 Clone leaves no checkpoint behind

```bash
ssh root@$HOST "virsh checkpoint-list <source-vm> --name"
```
Must be unchanged by the clone — checkpoints belong to the backup engine only.

### 17.4 Identity regeneration off

Clone with `regenerateCloudInit: false`: a VM from each starter template, renamed inside the guest, and a Debian VM
with a second NIC on a network with fixed addresses. Each clone has a network, on both NICs, with the fixed address
VirtPilot shows for it. Its hostname, SSH host keys and `/etc/shadow` are the source's, and `cloud-init status --wait`
ends with 0. A `password` in the same request is not taken, and a warning says so. Before 2.18.4 Debian, Ubuntu 24.04
and Arch had no address at all, as a guest looks for its NIC by the source's MAC.

Then copies of a VM with no seed in its drive, which up to 2.18.3 came up as their source. Each has the name and the
password it was given:

- a clone of one of those clones, and of one whose seed was ejected (`virsh change-media <vm> sda --eject --config`, `sdc` too);
- a clone of a VM with an ISO in `sda` and in `sdb`: both stay, and the seed is in drives of its own;
- a clone of a VM from before 2.18.4, with no virtio-scsi controller: its seed is on SATA alone;
- a clone of a VM whose seed is in a drive on USB (`virsh edit`): its own is there too;
- a backup whose `manifest.json` has the seed in another folder, restored as a new VM, with no warning about a missing disc.

A password of more than 256 bytes for a clone is refused before anything is copied. A VM that has such a one from before
2.18.4 can be cloned without naming a new one.

A VM installed from an ISO on a network with fixed addresses, cloned: the warning says which address is set aside and
which one the guest still has.

### 17.5 Concurrent clone refused

Fire two clones of the same source at once. The second must return **409**, not
corrupt the first.

### 17.6 Attached ISO carried over, seed not

A source with an ISO on `sdb` and a cloud-init seed on `sda`: the clone keeps the
ISO and gets its **own** seed (or an empty `sda` if VirtPilot has no user on record for the source).
`virsh dumpxml` on the clone must contain no reference to the source's UUID.

---

### 17.7 A clone gets an address of its own

Clone a VM that uses systemd-networkd (Ubuntu's cloud images) on a NAT network, and run both: two leases, two
addresses. Before 2.18.0 dnsmasq knew them by the machine-id both disks hold and gave them the same one. A network
made before does it from the next time it starts.

So once more on a host upgraded from 2.17.0 that hasn't restarted since (`virsh net-dumpxml` has no `dhcp-ignore-clid`,
with `--inactive` it has):
1. A clone of each starter image, with "own identity" on and off, beside its source. Each has an address of its own, as its
   seed has the guest ask by its network card (`dhcp-identifier: mac`). Arch's hasn't, as its cloud-init drops that line, and
   the clone's result says what to do.
2. A VM from `virt-install` and one from an ISO have no seed. Clone one, run both: they have one address, and the source has
   lost it. The clone's result said so, with a command. Run it in the clone as it stands there, restart the clone, start the
   source: each has its own. So says a VM made from a backup of one. Once with a Debian that has `/var/lib/dbus/machine-id` as
   a file: with only the other one removed, `systemd-machine-id-setup` gives the old ID back from there.
3. The clone has two leases then. `ip neigh flush dev vp0`, and its Network tab still shows the newer one.
4. Restart the host, or that network with nothing on it: the same clone has an address of its own, and its result doesn't
   mention one. A VM on libvirt's own network, `default`, always does.

---

## 18. Device passthrough

Needs bare metal (or a VM with an emulated IOMMU) with VT-x/AMD-V and VT-d/AMD-Vi on. The 2026-10-21 run used an
Intel S2600BP (2× Xeon Silver 4114) with an NVIDIA L4, a BlueField-3 (ConnectX-7) and an Intel X550.

### 18.1 Host checks

`GET $URL/api/devices` → `host.checks`. With VT-x/VT-d off in the firmware: `pciReady: false`, "Hardware
virtualisation: Off in the firmware settings" (the journal's "VMX (outside TXT) disabled by BIOS" is what tells
firmware-off from unsupported), IOMMU "Off in the firmware settings" (no DMAR table), interrupt remapping "Needs the
IOMMU first". With them on: all four ok, and the Devices page folds the checks to one line.

### 18.2 What is offered

Every PCI function is offered, travels inside an offered device's group, or is hidden with a reason
(`devices + members + hidden == lspci count`). The host's root-disk controller, the NIC with the default route and the
BMC VGA (connector enabled) must be hidden as "host". `POST /api/vms/$UUID/devices {"deviceId":"pci_<root nvme>"}` must
refuse with the reason.

### 18.3 Groups

Attach a device whose group-mate has a host driver (bp8: xHCI `00:14.0` with the PCH thermal sensor `00:14.2`): both
hostdevs land in the config, the VM starts, the guest sees both. Before 2.15.0 this failed with "group 39 is not viable".

### 18.4 GPU end to end

UEFI VM, attach the GPU, start, install the vendor driver in the guest (`ubuntu-drivers install --gpgpu` plus
`nvidia-utils-<n>-server`), `nvidia-smi` shows the card and its full memory. Stop (graceful and forced), start again:
the card comes back. On BIOS firmware the attach is refused (SeaBIOS cannot place a 32 GB BAR; the guest crashed with
`KVM_SET_USER_MEMORY_REGION failed`).

### 18.5 Live changes

Running VM: a NIC or HBA attaches and detaches live (the host driver takes it back); a GPU or a group attaches and
detaches at the next start/stop, with Undo for a pending detach; a chipset-integrated endpoint ("No more available PCI
slots" live) joins at the next start. USB attaches and detaches live, and shows as one row (libvirt adds the bus and
device number to the running copy).

A guest that ignores the unplug (no `acpiphp`, or still in its firmware) keeps the device: the answer says it leaves
when the guest does, or when the VM next stops, and the row stays until then.

### 18.6 Before a start

Each refuses with words: a hostdev for an address that doesn't exist (`virsh attach-device --config` accepts one), a
group-mate still on a host driver, the device in another running VM, guest memory above MemAvailable, a big-BAR card on
BIOS. A missing device's row has a working Detach.

### 18.7 Snapshots, clones, backups

Running VM with a PCI device: snapshot succeeds (disk-only, external), the VM stops and starts again (the chain cache is
dropped; before 2.15.0 a template-based VM failed with "Permission denied" on the template under AppArmor), revert keeps
the devices. Clone: no hostdevs, and a warning says the devices stayed. Backup of the running GPU VM: libvirt tier, OK.

### 18.8 Keep for VMs and virtual functions

Keep a device: `driver_override` is `vfio-pci`, `/etc/virtpilot/passthrough.conf` has `keep <addr>`, and after a VM
using it stops it stays on vfio-pci. Set virtual functions on an SR-IOV NIC: they appear as offered network cards in
their own groups, and one passes through (the guest's mlx5_core binds it). Reboot: `virtpilot-passthrough.service`
runs before libvirtd and both settings are back.

On a host reached only over SSH, know the uplink and the root disk's controller first and never touch either, and
arm the BMC's watchdog (`ipmitool mc watchdog`) before a driver change, so that a hang resets the host by itself.

### Cleanup

Detach every device, give kept devices back, set virtual functions to 0, delete the test VMs.

---

## 19. VXLAN networks

Needs VT-x or AMD-V for speed, and a second machine on the internet for the tunnel checks. The second machine doesn't need VirtPilot: a VTEP in a network namespace is enough. Use a real public address on the host under test, because whether strangers can reach the VXLAN is part of the test. Testing from the host itself proves nothing.

**The ID.**

1. New network, VXLAN, Next available: gets 100. The next one gets 101. Delete both: back to 100.
2. Choose 5000: created. Choose 5000 again: 409 naming the network. 0, 16777216, 1.5 and `abc`: 400. 1 and 16777215: created.
3. `ip link add foreign9 type vxlan id 9000 dstport 4789`: 9000 is refused naming `foreign9`, and shows as used in the form before Create. An ID equal to the next available one is skipped.
4. Five creates at once: five different IDs, all recorded.
5. `ip -d link show type vxlan` shows each `vpx<ID>` with its ID, on bridge `vpbr<ID>`, and `state DOWN`.

**VMs on it.** Create two VMs from a template with NAT (primary) and a DHCP VXLAN ticked, and one with only the VXLAN.

6. Both NAT VMs get a VXLAN address. `ip route` in the guest: the default route is on the NAT NIC only. DNS and internet still work. `resolvectl dns eth1` is empty.
7. `cat /sys/class/net/eth1/mtu` in the guest is 1442 with nothing configured. `ping -M do -s 1414` to the other VM works, and 1415 is refused by the guest.
8. The VXLAN-only VM reaches the others and has no default route and no internet.
9. A VM on another VXLAN can't reach this one, and a NAT VM can't route into it through the host.
10. `ss -uln | grep 4789` is empty and `iptables -S | grep VP-VXLAN` is empty.
11. A static pool: each VM has the address chosen in the wizard. None mode: a VM boots without waiting for DHCP.
12. Connect a VM (running): the NIC appears at once with the MTU, and is kept for next boot. On a stopped VM: saved, and it starts with it. Clone a VM on a static pool: the clone gets a new address and keeps the MTU.
13. Delete a VXLAN with VMs on it: the dialog names them and Delete waits, and the API says 409 naming them.
14. The Overview's address and the SSH console use the primary NIC's address; a VM only on a VXLAN shows its lease. A stopped VM shows no address. Firewall Apply on a VM with NAT + VXLAN: `iptables -S FORWARD` has the NAT address and never the VXLAN one. On a VM only on VXLANs: 409 with the reason, no FORWARD jump, and a NAT VM still can't route into the VXLAN.
15. A create that fails late (a bad hostname) gives its static address back. A rate limit that is refused adds no NIC and keeps no address.

**VLANs in the guest.** Between two VMs on one VXLAN, with `ip link add link eth1 name eth1.10 type vlan id 10` and for QinQ `ip link add link eth1 name eth1.100 type vlan proto 802.1ad id 100`, then `ip link add link eth1.100 name eth1.100.200 type vlan id 200`.

16. 802.1Q, 802.1ad + 802.1Q and 802.1Q + 802.1Q: each passes `ping -M do -s 1414` at the MTU the VLAN interface inherits, and iperf3 flows.
17. `tcpdump -enni vpbr<ID>` (no filter: the kernel holds the outer tag as metadata, where a filter on `ether proto 0x88a8` never sees it) shows the tags as the guest sent them.
18. VLAN 31 on one VM and VLAN 32 on the other, same subnet: no traffic. Same outer tag with different inner tags: no traffic. The same VLAN ID on another VXLAN: no traffic. Give each VM only its own side: a VM holding both answers ARP across them, and proves nothing.
19. The same on an e1000e NIC, and on a NIC added to a running VM.

**Remote hosts.** Send crafted frames from the other machine (a UDP datagram to port 4789: `08 00 00 00`, the 3-byte ID, `00`, then an Ethernet frame) and watch `tcpdump -ni vpbr<ID>`.

20. No remote hosts: not delivered. A remote host listed that isn't the sender: socket open, `-A INPUT -p udp -j VP-VXLAN` first in INPUT, still not delivered. The sender listed: delivered. The sender listed on another VXLAN only: not delivered on this one.
21. On the other machine, a VTEP with the same ID and MTU: ping both ways, at full size with `-M do`, with no tag, one tag and QinQ. iperf3 flows. Capture `udp port 4789` on the host's own NIC: no fragments, nothing over 1500 bytes, source address is the routed one. The panel shows machines seen behind the remote host, and the Remote hosts dialog shows bytes.
22. Delete the INPUT jump, flush the chain, restore a stale chain of the same size, `ip link set vpx<ID> nomaster`, delete the flood entry, delete the device: each is put right within 35 seconds, and traffic flows. `virsh net-destroy` its libvirt network: the bridge is back within 35 seconds, and running VMs are back on it.
23. Fail closed: remove the chain and make the `xt_u32` module unavailable. Within 35 seconds the tunnel is down and nothing listens; the panel says why; changing remote hosts is refused and the record is unchanged. Put the module back: up again and the problem clears.
24. `systemctl restart virtpilot`: rule count unchanged, one flood entry, traffic still flows.
25. `ufw --force enable` with default deny: the remote host still passes. `modprobe br_netfilter`, `bridge-nf-call-iptables=1`, FORWARD policy DROP (a host running Docker): VMs still reach each other, across the tunnel too, tagged too.
26. Remote hosts emptied: device down, no socket, no rule, chain or jump, no flood entry; VMs on this host unaffected.
27. Another UDP port: listens there, the rule follows it, gone on delete.

**Reboot.** Two VMs on autostart, a remote host listed, then reboot.

28. With nobody touching it: VMs running, devices back on their bridges in the right state, flood entry, rules and jump in place, VMs reach each other at full size, the tunnel works, and a VM left off starts on its VXLAN.

**Attached outside VirtPilot.** Attach a VM by the network's name, not its bridge: `virsh attach-interface <VM> network virtpilot-<id> --config`.

29. Stopped, or running with the NIC defined before it started: it is in the panel's Connected VMs with its lease, and Connect a VM no longer offers it. Its Network tab names the network and its type, and Add NIC doesn't offer that network again. `GET /api/vms/<uuid>`: `source` is `vpbr<ID>`, and `type` is `network`.
30. `ip link delete vpbr<ID>` with it running: within 35 seconds the bridge is back with its tap on it, and it reaches the others again. With it stopped: Power on brings the bridge back, and it starts.
31. A VM only on a VXLAN by name: the Firewall tab says the rules don't apply, and Apply gets a 409.
32. Remove NIC names the network, and `virsh domiflist` no longer lists it. On a NAT network by name, its Port forwards section is there. A libvirt network VirtPilot doesn't know, such as `default`, shows under its own name. A static network with nothing allocated says "Set inside the VM".
33. On a running VM, `--config` as above: the NIC shows only under `virsh domiflist --inactive`. The panel says "From its next start", its Network tab row says "from its next start" and "Not connected yet", and Reboot doesn't change that: only a shutdown and start does. The delete is refused naming the VM, a rate limit goes in, and Remove NIC says the running VM isn't touched, then takes it off the saved definition with no error.
34. On a running VM, with no flags and `--model virtio`: the NIC shows only in the live listing, marked "until its next start". The delete is refused. A rate limit goes in and reads back. A port forward and Lock IP are refused, and the Port forwards section isn't there. Remove NIC takes it off once the guest answers, with the saved definition untouched.
35. Start with its network stopped or undefined: a network of VirtPilot's names its bridge and the Networks page; one it doesn't know says `virsh net-start`, or that it no longer exists. Neither shows `Command failed`.
36. A VM only on a VXLAN by name, with chains `VP-IN-<id>` and `VP-OUT-<id>` left from before and FORWARD jumps to them: Firewall Apply gets a 409 saying none are in force, and the chains and jumps are gone. With a NAT NIC saved for its next start: still a 409, and they stay.
37. With `virsh edit` on a running VM, move a NIC's saved copy to another network: two rows with one MAC, the VM on both networks' lists, and neither network can be deleted. Remove NIC names both and takes both. On a libvirt network with `<forward mode='bridge'/>`, a running VM's `domiflist` says `bridge` and `--inactive` says `network`: one row, unmarked, and Remove NIC takes it from both.
38. A VM with a NAT NIC under deny-all, with a forward added on a second NAT NIC: `iptables -S FORWARD` has its jumps on the first NIC's address and the forward's too, above the forward's ACCEPT. The same after `systemctl restart virtpilot`. A forward on the first NIC whose reservation gives it a new address: the jumps go to that address.
39. A port forward on a NIC with no address, with another VM holding the network's lowest address by lease: the forward takes the next address. On a NIC moved here for its next start, with ARP still naming its address on the old network: the forward gets an address on this one.
40. Clone a running VM with a NIC saved for its next start and another plugged in until then: the clone has the saved one with a new MAC, and not the other. Suspend a VM and `ip link delete vpbr<ID>`: its tap goes back on the bridge. `virsh define` a VM with a space in its name on a network: the delete is refused naming it.

**Width.**

41. At 1024 with the sidebar open, the table's `scrollWidth` is at most 702 with the longest values allowed: ID 16777215, VM and network names of 63 characters with nowhere to break, a 15-character VM address and remote host, and a CIDR such as `192.168.100.128/25`. Names wrap, nothing is clipped, and Delete is in view. The same names on a VM's Network tab fit too, with a 15-character address and a rate limit, and stay inside every dialog they appear in: measure the text with a Range, since a long word overflows its paragraph without the paragraph's box growing.

**Reads.**

42. A port forward or `POST /api/networks/<id>/reserve` through the API for a MAC on another network, a MAC on no NIC of the VM, another VM's MAC on this network, and a NIC that has gone but left a reservation: a 400 saying the VM has no such NIC, with no forward, no reservation and no DNAT rule. A host port already taken: a 409 with no `Error:` in front.
43. A record of an OS bridge, with a libvirt network VirtPilot doesn't know on that bridge (`<forward mode='bridge'/>` on it, or owning it as `default` owns `virbr0`) and a VM on that network by name. Stopped and running: `source` in `GET /api/vms/<uuid>` is the bridge, one row, the Network tab names the record, Add NIC doesn't offer it, the record counts it as connected, and Remove NIC works. With no record of the bridge, the network shows under its own name. A real bridge called what such a network is called stays itself.
44. Make `domiflist` fail (a wrapper on the backend's PATH). `GET /api/vms/<uuid>` is a 503, and the VM's page says it can't read the VM, not that it was deleted. Deleting a network with a VM on it, Remove NIC, a rate limit, firewall Apply and a forward all stop with an error and change nothing, with no command line in what they say. Add NIC with a rate limit fails and takes the NIC back off. The VM list is unaffected, Power on still starts the VM, and a backup and a clone go ahead.
45. Clone a VM with NICs on bridges and by name: every MAC in the clone's XML is new, with `domiflist` failing as above too. Empty the `nics` of a backup's `manifest.json`, as a backup taken during such a failure has it, and restore it as a new VM: every MAC is new.
47. With `domiflist` failing, and again with `dominfo` failing with a reason other than "no such domain": a restore onto a running or paused VM is refused with its disk untouched, a disk move and a download on it are refused, a rename to a name in use is a 409 with both VMs still there, the VM list is an error rather than rows with no CPUs, and the Backups page doesn't call the VM orphaned. A stopped VM's disk move rewrites its XML. A VM that really has gone is a 404. A rename whose `virsh define` fails leaves the VM under its old name.
46. Count the `virsh` processes behind each read (a wrapper on the backend's PATH): the VM list starts 2 plus one per running VM however many VMs there are, the delete dialog's check 2, a VM's addresses at most 3.

**A static pool's addresses.**

48. A static VXLAN with a machine on its bridge holding an address (a real guest, or a namespace on a veth): Add NIC and the wizard on that address get a 409 naming its MAC, or the VM if it is one, and nothing is allocated. A free address goes through in about a second. Guest with `qemu-guest-agent` that set its own address: gone from the pool's list, and "251 of 253 free" counts it. The host's own address on the bridge is neither offered nor taken. A gateway that answers for everything (proxy ARP) doesn't block anything. With `arping` moved away, allocation still works. A clone with the first free address held takes the next.

**A VM on its way.**

49. With a slow `virsh define` (a wrapper on the backend's PATH): deleting the network while a VM is being made, cloned or restored, or a NIC added, is a 409 naming it, and the delete dialog says it is being added and Delete waits. It arrives. A VM that fails to arrive holds nothing afterwards. With a slow delete under way, a new VM on that network waits, then is told the network has gone, with nothing made.

**A firewall an older version moved.**

50. A VM with two NAT NICs and a deny-all firewall, with a web server inside and a forward on each NIC, reached from outside the host. Apply: jumps on both NICs' addresses, above each forward's ACCEPT, and both forwards are dropped. With an allow rule for the port: both answer. A new forward on either NIC after Apply: its address joins. The Firewall tab lists the addresses. Delete a forward on the second NIC: its address leaves, and the first NIC's stays.
51. Rules from before 2.17.0, as a file with no `applied`, in force on one NIC: at a start the file gets a copy, from the saved rules if `appliedHash` says they are what was applied, and otherwise of what `iptables -S` lists, so a saved draft is never put in force. A second routed NIC isn't added and nothing goes across the bridge until Apply, and the tab says so. Delete the chains, as a host restart does, and restart the backend: back, as they were, ahead of any forward.
52. A rule saved and not applied: the tab says so, and Apply clears that. An allow default with a drop rule: the chain ends in RETURN, and forwards answer. Apply with the VM off, or no address yet: 200, with a warning, and the rules go on when it has one. Remove NIC, stopped or with the guest letting go: that NIC's addresses leave the jumps, by the regular check if not at once. Delete a forward and add two at once: all three work and the records add up. An `ip-allocations.json` row for a VM libvirt doesn't have, from before a start: freed at that start.
53. **Keeping a firewall in force, on a real reboot.** Rules with a default of drop and an allow, a forward with and without a rule, the VM set to autostart. From another machine, every half second, across `systemctl reboot`: the filtered port never answers, and the allowed one does once the guest is up. The activity log says the rules were put back.
54. Reach a NIC's new address (a new lease, or `ip addr add` in the guest and a ping to the gateway): the firewall is on it within 15 seconds, with an entry in the log. Answer for that address from another MAC, or lease it to a MAC no VM has: it stays. Lease it to another VM's NIC: it comes off. A forward naming it: it stays whatever happens. `iptables -F` the chain, or delete one jump of a pair, or put a forward's ACCEPT above the jumps: put right within a pass.
55. **Across a bridge, with real frames.** A guest on an OS bridge with a default of drop, an allow and established on: from a machine on that LAN the allowed port answers and another doesn't, and nor does ping, and nor does a frame sent to the broadcast MAC with the guest's IP inside (`ip neigh replace <ip> lladdr ff:ff:ff:ff:ff:ff`). The same from another VM on its NAT network and on its VXLAN. The guest still reaches out and gets answers. IPv6: a ping is dropped, neighbour discovery works, and an allow rule with no address holds. A VLAN tagged in the guest gets the default, and a rule for all traffic lets it through. NAT out and forwards still work with connection tracking on the bridge. Restart the VM: its new tap is in the filter within a pass, or at once if the hook is active. A VM only on a VXLAN: Apply works.
56. **The hook.** With the VM on an OS bridge set to autostart and a probe on the LAN from before libvirt starts, across a real reboot: `nft list map bridge virtpilot to_vm` has its tap before QEMU has been going half a second, and no errors under `journalctl -t virtpilot-firewall` with AppArmor enforcing.
57. **A forward on a second NIC**, with no policy routing in the guest: answers from outside, and the guest logs the network's gateway as the client. On the first NIC it logs the real client. A source rule allowing the real client lets it in; one allowing only the gateway doesn't. Turn it off on the row: the rule goes. Existing forwards on a second NIC settle to on by themselves, once each, logged.
58. **A pool and a stopped guest.** A guest on a static pool sets itself an address, with an agent: it is noted within 30 seconds. Stop it: the address isn't on offer, and a new VM asking for it is refused, naming the stopped VM. It starts on another address: the first goes back on offer. Delete it: forgotten. Taking a free address takes about three seconds.
59. **Revert onto a network that has gone.** A stopped snapshot with a NIC on a network deleted since: comes back without it, starts, and says so. A running one (BIOS, as UEFI VMs take disk-only snapshots): comes back with its memory, the NIC in the guest connected to nothing and `onlyIn: live`, and gone at its next start. Revert past a NIC with a forward: the forward and its rules go. Rename a VM with internal and external snapshots, UEFI too: all still listed, and they revert. Move a disk across filesystems: start, rename, delete, snapshot and backup are refused while it copies, a NIC added meanwhile survives, and started behind the app the copy is thrown away.

**Uninstall.** `uninstall.sh`: no `vpx*`, no `vpbr*`, no `VP-VXLAN`, no `virtpilot-*` libvirt network.

---

## 20. Managed bridges

A reboot is the only test of the boot path: libvirt autostarts networks once per boot, so restarting it proves nothing. Needs a spare NIC. With no cable on one, a veth with its far end in a network namespace running a switch, `dnsmasq` and a gateway address serves as the NIC: the API takes any interface name, though the form only lists physical ones.

**Making one.** Bridge, with a spare NIC that is down.

1. `virsh net-list --all` shows its `virtpilot-*` network active with autostart. `virsh net-dumpxml`: no `<ip>`, no `<forward>`. `/sys/class/net/vp<N>/bridge/stp_state` is 0, `/proc/sys/net/ipv6/conf/vp<N>/disable_ipv6` is 1, no `dnsmasq` for it.
2. The NIC's `master` is `vp<N>` and it is up (`flags` bit 0). A VM on the bridge gets a lease from the DHCP server behind the NIC and reaches its gateway.
3. Refused with a 409 and nothing left behind (`ls /sys/class/net`, `virsh net-list --all` unchanged): a NIC with an IPv4 address, one with only a default route (`ip route add default dev X metric 9999`), one with only an IPv6 default route, one on another bridge (which it stays on), one another network has, one not on the host. A name that isn't one: 400.
4. A failure after the bridge exists (`physicalNic: "lo"`) reports the error, removes the network and bridge, keeps no record, and the next create gets the same `vp<N>`.

**After a reboot.** Bridges with and without a NIC, a VM set to start at boot on each. Name a NIC in netplan on one of them (`eno2: {dhcp4: false, optional: true}`): networkd takes a NIC it manages off its master when it configures it.

5. The bridge is there and its libvirt network active. Each NIC netplan doesn't name is on its bridge and up within 45 seconds, and the one it names within three minutes, with the page saying why meanwhile. `journalctl -u libvirtd -b` has no "Cannot get interface MTU". The Networks page shows no problems.
6. VMs set to start at boot are running, each has a lease from behind the NIC and reaches the gateway. VMs not set to start at boot stay off, as for any VM on this OS, and start when asked.
7. For the gap between a VM starting and its NIC being on the bridge, compare `starting up` in `/var/log/libvirt/qemu/<vm>.log` with `[bridge]` in `journalctl -u virtpilot -b`: a few seconds at most, and usually the NIC is first.

**Upgrading.** On the previous version: a bridge with a NIC, a floating one, and VMs running on both. Keep `ping -i 0.2` running from a VM to the gateway and to another VM on the floating bridge. In-dashboard upgrade.

8. Neither ping loses a packet. The bridge's `ifindex`, its ports and the VMs' uptime are unchanged. A NIC the previous version left down is now up: bring it up by hand first to measure the pings. The record has `libvirtName`. `virsh net-list --all` has its network inactive with autostart. `systemctl restart virtpilot`: nothing changes.
9. Delete one now: its plain bridge goes, its libvirt network goes, its NIC is free and down.
10. Reboot. Each one is now owned by libvirt: its network active, `stp_state` 0, and step 5 and 6 pass.
11. A host where the previous version lost the bridge in a reboot: upgrade alone brings it back with its NIC, and the VMs start.

**What is put back, within about 35 seconds, with VMs running and without restarting them.**

12. `ip link set <nic> nomaster`. `ip link set <nic> down`. Traffic passes again.
13. `ip link delete vp<N>`, with libvirt still saying active. `virsh net-destroy <name>`. `virsh net-destroy <name>; virsh net-start <name>`, which falls between two passes. The bridge, every running VM's tap and the NIC are back, and traffic passes. The same on a VXLAN's bridge: `ip link delete vpbr<ID>`.
14. Stop a VM, `virsh net-destroy <name>`, start the VM at once: it starts, with its bridge back. Another VM still running on that bridge is reconnected.

**What is never taken, within about 35 seconds.** After `ip link set <nic> nomaster` each time.

15. `ip addr add 192.0.2.7/32 dev <nic>`: it stays off, the Networks page says why, and the journal says so once, not every pass. `ip addr del`: back on. The same with the NIC on the bridge: the pass lets go of it, and the address works.
16. The same with `ip -6 addr add 2001:db8:77::7/64 dev <nic>`, `ip route add default dev <nic> metric 9999` and `ip -6 route add default dev <nic> metric 9999`.
17. `ip link set <nic> master other`: it stays there and the page says why. Delete the network: it stays on `other`, and stays up.
18. Delete the NIC (a veth): the page says it isn't on this host. Make it again: back on, and up.
19. A NIC netplan names (`networkctl reload` to apply; `.network` files aren't readable by the service, so this is judged by `ADMIN_STATE`). `dhcp4: true`, the DHCP server stopped: off the bridge at once, and the page says it is waiting. Start the server inside two minutes (networkd asks again at about 62 s and 126 s, so it can take that long to notice): the NIC gets the address and stays with the host. `dhcp4: false`, or nothing answering: on the bridge after two and a half minutes, and traffic passes. `networkctl reconfigure` then takes it off again, and it goes back, once. With `dhcp4: true` after the host has had a lease, stop the server and flush the address, as a cable pull would: still off after three minutes, with `nicClaimed` on the record. Take it out of netplan: back on.
20. A VLAN on the NIC with the host's address on it (`ip link add link <nic> name <nic>.100 type vlan id 100`), the parent on the bridge: deleting the network leaves the parent up, and the VLAN passes traffic. uninstall.sh the same.
21. A record of the old type `public` naming `br77`, put in `networks.json` with the service stopped: no libvirt network and no `br77` after the start, no row in `/api/networks/bridge/status`. It deletes, touching nothing.

**Deleting.**

22. With VMs on it: the dialog names them and Delete waits, and the API says 409 naming them. With none: the network and bridge go, no `iptables-save` line names the bridge, and the NIC is free and down.

**The rest.**

23. `uninstall.sh`: no managed bridge is left, including a plain one from before the upgrade, and a real NIC that was on one is free and down. An OS bridge is left alone, even one called `vp<N>` attached with Existing OS bridge: only bridges named by a `virtpilot-*` libvirt network go.
24. Host with no managed bridges: no `virsh` from this feature on the 30-second pass (`libvirtd --timeout 120` still idles out with no VMs running).
25. Docker's state, `bridge-nf-call-iptables=1` and FORWARD policy DROP: a libvirt-owned bridge still passes traffic between VMs. To undo it, set the sysctl back to 0 and **leave the module loaded**: `modprobe -r br_netfilter` also unloads `bridge`, which deletes every bridge on the host.

---

## 21. SAN and NAS storage

One host is enough: an LVM volume exported over loopback behaves as a remote one does, and can be cut at will.

```bash
# iSCSI with two paths (targetcli), on 127.0.0.1 and 127.0.0.2, multipath in front, ext4 on /dev/mapper/mpatha
# NFS: /etc/exports.d/qa.exports with root_squash; no_root_squash and all_squash as further runs; v3 and v4.2
# SMB: smbd on loopback, mounted with uid=virtpilot,gid=virtpilot,file_mode=0664,dir_mode=0775
# Cutting one off, with a timed undo:
iptables -I INPUT -i lo -p tcp --dport 3260 -j DROP; (sleep 120; iptables -D INPUT -i lo -p tcp --dport 3260 -j DROP) &
```

1. **In use.** Sections 3 to 10, 14, 16 and 17 with the volume as the storage directory. On NFS no file may end up `root:root` (`no_root_squash` is the export where libvirt can do that), and VMs start under AppArmor.
2. **One path of two gone.** Guests and pages don't notice.
3. **The server silent** (dropped, not refused). Every page answers within its 10 seconds, those that need nothing from it at their usual speed, however long it lasts: the Storage page says "Not answering", the VMs on it can't be started and say why, everything else works. A guest's writes stop and go on when it is back, with nothing lost.
4. **The volume not mounted** (`umount`). "Not mounted". Uploads, new VMs, moves and backups to it are refused, and the empty folder underneath is still empty. A VM with its disk there isn't "missing" its disk. Mount it: all is back without a restart.
5. **Shut down after errors** (iSCSI, both paths gone past multipath's patience): "Disk error", and mounted again it works.
6. **Read-only, and full.** Copies that don't fit are refused before they start, and the volume isn't filled. A guest that fills it is paused, its page says why, and Resume goes on once there is room.
7. **At boot, with the server off.** The dashboard answers within seconds and says what is missing. Turn it on minutes later: the VMs set to start with the host start by themselves, once, and one that was shut down by hand meanwhile stays off.
8. **`BACKUP_ROOT` on the share.** Full, incremental, verify, restore, restore as new and retention. Unmounted, a scheduled backup fails in words and nothing lands underneath; retention deletes nothing.
9. **A disk moved** between local, iSCSI and NFS, and each way back, with snapshots on it.
10. **Delete with it away.** Refused, then "Delete anyway" forgets the files; they aren't listed when it is back.
11. **Two hosts, one NFS folder.** Restart one's VirtPilot while the other is downloading an ISO into it: the download gets done. Kill the service in the middle of one: only its own host sweeps the half file, at its next start. With one `BACKUP_ROOT` between them and the other's backup two months old (`createdAt` in its `manifest.json`), a restart of either leaves it there, and the Backups page says which host it is from.
12. **Disks of VMs this host doesn't know**, as in 11, or made by hand: `qemu-img create -f qcow2 -F qcow2 -b <a template here> <volume>/vms/<any UUID>/disk.qcow2`. Deleting or moving the template asks and says where the disk is, "Delete anyway" and "Move anyway" do it, and the disk isn't touched. With a VM of this host built on it as well, with the volume away too, or with disks kept from one, it is refused, with `anyway=true` as without.

13. **Mounted on use**: `autofs` with an indirect map and a timeout of 4 s (`nas -fstype=nfs4,rw,nobind 127.0.0.2:/srv/x`; without `nobind` it binds a local folder instead), and in fstab `noauto,x-systemd.automount,x-systemd.idle-timeout=4`. After each idle spell: figures on the Storage page, a VM made there, started, its snapshot. The same with `umount` a moment after the page has shown it, as autofs does by itself with `strictexpire`. While the VM runs the share stays. With the folder gone from the server, "not mounted", saying that the host mounts it when it is used and that this failed; with the automounter stopped, that it is to be mounted. Nothing else may look at the folders meanwhile, an open Storage page included, or they are never idle.
14. **A file system without figures**: any FUSE file system without `statfs` (`stat -f -c '%b %a'` says `0 0`). Upload, download, VM, clone and a disk moved there and back; the Storage page says that it doesn't say how full it is.

SMB: kernel 6.8's client can hang for good when the server goes in the middle of a write, with QEMU in state D and a reboot as the only way out. Do that one last.

---

## 22. Host packages

A disposable host or VM whose root disk needs a driver to boot (SATA or NVMe, not virtio), with updates pending.

1. Dashboard → Updates → Host packages: the count is what `apt-get -s upgrade --with-new-pkgs` says. Held, kept-back and phased ones are counted apart.
2. **Upgrade all.** It runs in `virtpilot-apt.service`. The window follows it through the restart of nginx and of VirtPilot itself.
3. **`lsinitramfs /boot/initrd.img-<newest> | grep -c '\.ko'` is in the hundreds.** Before 2.18.0 it was 0.
4. Reboot. It comes back, on the new kernel if there was one, and the "needs a restart" line is gone.
5. A host broken by an older version: `update.sh` says that the image "holds no drivers" and rebuilds it, and 3 holds afterwards.
6. While Ubuntu's own `unattended-upgrades` runs: it waits for apt's lock and doesn't fail.
7. Restart the host while it runs: Logs, and a page that was left open, say that it was cut short, not that it worked.
8. **Cut its power instead** (`virsh reset` on a nested host), once early in unpacking, where `apt-get -s upgrade` itself then fails with "Unmet dependencies", and once while it is setting up. The card says how many packages are half installed, never "Up to date". Its button, "Finish upgrade" if there is nothing else to upgrade, sees to it: `apt-get check` is quiet, `dpkg -l` lists nothing but `ii`, and 3 holds. So does `update.sh`.
9. `umount /boot/efi /boot`, then **Upgrade all** with a kernel pending: it says that it mounts them, and the new files are on the partition, not in the folder underneath.

---

## 23. Firewall rules

From outside the host, or from another VM on the network, never from the host itself: its own packets don't pass FORWARD.
A listener in the guest per port, and one that counts UDP.

Inbound and outbound, each with a default of allow and of drop: one port, a range, a list, no port at all; TCP, UDP, ICMP
by type; a source address, a source range, a destination; two rules of which the first wins; IPv6 across a bridge, which
a rule without an address covers too.
Then the same after a restart of the backend, a restart of the VM and a restart of the host. A field a rule of that kind
can't use is refused with its name. A rules file that can't be read is an error on the tab, and what was in force stays.

---

## 24. Uninstall and reinstall

On a disposable host with: a running VM, a stopped one, one with snapshots, one with a checkpoint, a vTPM VM, a port
forward, a firewall, a VXLAN, a managed bridge, a storage directory elsewhere, **a volume mounted at
`/var/lib/virtpilot/backups`** with backups on it, and a VM, network and iptables rule of somebody else's.

1. `uninstall.sh` names both volumes before it asks, and again at the end. So it does the templates that a disk on one of them, or a disk of somebody else's VM, is built on (`qemu-img create -b`).
2. Gone: every VirtPilot VM (`virsh list --all`), its networks and bridges, `VP-*` chains, `virtpilot-` rules in `nat` and `filter`, the nftables table, the libvirt hook, the units, the sudoers file, the user, `/var/lib/virtpilot` but for the volume, and its line in `/etc/gitconfig`, with the file itself if nothing else was in it.
3. **Every file on both volumes is still there** (`find | sort` before and after), and `qemu-img convert` still reads every disk on them. Before 2.18.0 the one inside `/var/lib/virtpilot` was emptied, and the disks on the other lost their template. A volume mounted under a name with a tab or an accent stays too, in any locale.
4. Somebody else's VM, network and rule are untouched, with `--purge-deps` too, which then leaves QEMU and libvirt. With no other VM it takes both, and `default` with them: no `virbr0`, no `dnsmasq`. A network with something else on its bridge stays (`ip link add d0 type dummy; ip link set d0 master virbr7 up`). `systemctl show -p LoadState --value virtpilot-passthrough` says `not-found`, also when the unit had run since the host started.
5. With libvirt stopped it refuses to begin. So it does, within a minute and naming the VM, while one runs on a share that gives no answer (drop TCP 2049): libvirt waits with such a VM for ever. With that VM off it goes through, and all of `templates` stays, as what the disks on the share are built on can't be told.
6. Install again, `BACKUP_ROOT` on the volume: its backups are listed, verify, and restore as new VMs that boot.
7. `VP_RESET_PASSWORD=1 bash install.sh`: the new password works, the old one and every session signed in with it don't, VMs run on.
8. Once more with `/var/lib/virtpilot` a link to a folder on another disk, and a volume mounted inside that: the volume's files stay.

---

## 25. Activity log

Do one of everything and read Logs after each: one entry, under a name and never an ID, with a duration.

1. Storage directory: add, rename, remove, and remove one in use (failed, with the reason). Template and ISO: upload, upload again, rename, move, delete, delete again; download, and download what isn't there. The entry of a download comes when it is over, and has nothing of the URL after a `?`.
2. SSH key: add, add again, delete. Settings: each value that was set. 2FA on and off, and no secret in any entry.
3. Network, VXLAN and its remote hosts. Port forward: add, the same port again, change, delete. Each is under its VM's name with `Host port 8022/tcp to 10.0.1.5:22`, the deleted one too. Lock IP and Unlock.
4. Backup schedule: set, delete. Backup: delete. One with incrementals built on it asks first, and the question isn't filed. One past its days that goes with the next backup is. So is one of a VM that has gone, under the name it had.
5. Not filed: what makes no sense (400), a wrong 2FA code, closing the starter templates' card.
6. The filters: every entry is under exactly one of VMs, Backups, Networks, Storage and System, and all of them are in view at 390 px.

---

## 26. Hosts that aren't fresh ones

On disposable VMs of Ubuntu 24.04, which `cloud-init` can set up like this from the start.

1. **A hardened one:** `umask 077` for root (`/etc/profile.d`, `/root/.bashrc`), `/tmp` mounted `noexec`, `ipv6.disable=1` on the kernel's command line, `ufw` on with SSH alone let in, `locale: de_DE.UTF-8` with its language pack, a time zone that isn't whole hours from UTC (`Asia/Kathmandu`), Docker. From root's login shell the one-liner goes through, `ufw status` has port 3001, and the dashboard answers from outside. Once more over what an older installer left there (`VP_REF=v2.18.3`), which stopped at Node.js over the umask, and with that lifted at nginx over IPv6. Then one VM with all that leans on the host: a way out, a forward from outside, its firewall, the three consoles, a snapshot, a backup and its increment, a restore, a clone, and a schedule that runs at the right minute of that time zone. Restart the host: the VM, its forward and its firewall are back.
2. **Upgrade it from that shell**, with `bash /usr/local/virtpilot/update.sh`: the dashboard goes on offering upgrades (`repoOk` in `GET /api/system/version`), as the service can read `/etc/gitconfig` and the repository's `HEAD`.
3. **One with a website in nginx's default site:** it answers on port 80 after installing, and after installing again. On a host that had no nginx, nothing answers there. An app on Ubuntu's own Node.js 18 is on 24 after its next restart, as README says.
4. **One where port 3001 is taken** (`python3 -m http.server 3001`), then 3002, then 3001 by a website of nginx's own: the installer names the program within a second, and everything on the host still answers. Taken only once the installer is at work: it stops at nginx, whose websites still answer.
5. **One with nginx.org's own package,** which has neither `sites-available` nor `sites-enabled`: the dashboard and the website in its `conf.d` both answer.
6. **One whose network NetworkManager looks after,** as on Ubuntu Desktop (`network-manager`, `renderer: NetworkManager` in netplan), with two more network cards, each on a cable to another machine, and a DHCP server at the other end of the first. That card has an address at once: the form for a new bridge shows it as the host's, with the command that frees it below, and so does the refusal from the API. Freed, it is taken. A Wi-Fi card (`modprobe mac80211_hwsim radios=1` gives one) is refused with 409 and the reason, and nothing is left of that network. A VM on the bridge and with an address on the NAT network reaches the other machine, and does again within a few seconds after each of these: `systemctl restart NetworkManager`, `netplan apply`, `nmcli networking off` and `on`, Connect and Disconnect pressed for that card, its cable pulled, and a restart of the host, where it is looked at for three minutes. Take the file `/etc/NetworkManager/conf.d/virtpilot.conf` away with VirtPilot stopped, as an older version leaves the host, and start it: the card is back on its bridge within 20 seconds. Delete the network: the card is NetworkManager's again.
7. **And what must never cut that host off.** A record of the old type `public` that names a bridge NetworkManager runs (`br0`, with an address): it keeps its address. A card on a bridge's record that the host uses itself (as an older version leaves it: no `nicSpec`, no file, `nmcli device connect`), then a restart of the host with no DHCP server there: seven minutes later the card is still the host's, also while `nmcli` fails, and it has its address by itself once the server is back. The command on the Networks page gives it to the bridge, run just as it stands there, in each of these states: with an address, while it asks for one, once it has given up (three minutes without a server: `nmcli device disconnect` refuses that one, so there it is another command), and without a cable. So does deleting its connection, and `nmcli device set <nic> managed no`, which then holds over a restart of NetworkManager. It is not taken while networking is switched off (`nmcli networking off`, more than a minute), nor while NetworkManager is stopped or starts at the same moment as VirtPilot, with no address on the card: the host has it back afterwards. The host started again with its cards in other slots, so that another card has that name: it isn't taken, and the page says why. A VLAN of the host's on the bridge's card keeps its address through the upgrade and a restart.
8. **On Ubuntu 24.04's HWE kernel** (`linux-generic-hwe-24.04`), which that host has too, a VXLAN to the other machine over the second card: the Networks page says it is up, remote hosts can be added and removed, with the last one nothing listens on 4789, what comes from an address that isn't on the list is dropped, and `/var/crash` has no report of `ip`. Another program's VXLAN (`ip link add ... type vxlan id 101`) counts as taken. Then sections 8, 10, 11, 12 and 17 on that kernel.
9. **Uninstall on each,** with `--remove-install-dir --purge-deps`, with Docker there and a VM running that has a forward and firewall rules: no rule of VirtPilot's is left in `iptables-save`, ten times of ten, and Docker's are as they were; the websites answer, also one written into `nginx.conf` itself; NetworkManager has all its cards back.

---

## 27. One VirtPilot for hours

Most of these checks restart it, or find it just started, and what piles up in it shows only after long use.

1. `systemctl show virtpilot -p Environment` has `MALLOC_ARENA_MAX=2` after an install, and after an upgrade from 2.18.4. `update.sh` a second time leaves it in the unit once.
2. `VmRSS` in `/proc/<pid>/status`, a hundred sign-ins, and again: below 200 MB on 40 CPUs (2.18.4: from 99 to 734), 130 to 150 on three (533). `GET /api/vms` takes as long as before.
3. Sections 4 to 25 as far as they don't restart it, side by side, with one process under all of them. Every 30 seconds note its memory, open files and children, and how long `/health`, `/api/vms` and `/api/storage/dirs` take. Afterwards, with the VMs gone: no child is left, files and memory are about what they were ten minutes after it had started, and it answers as quickly.
4. Leave a running VM's page for a minute after having looked at it for one, and open it again: its Live charts start over. Another page in between for a few seconds: they go on.

---

## Findings log

Append per-run findings here. Format: `### YYYY-MM-DD — vX.Y.Z (host)` then bullet list.

### 2027-01-02 — 2.18.4 as released, and what 2.18.5 puts right (bp7 and a nested host)

The released 2.18.4 went on by the dashboard's own button: from 2.17.0 on bare metal in 62 s, with a forwarded port answered every second of it, and from 2.18.3 on a nested host in 54 s. Everything of before was there and worked. Then that upgraded host ran every kind of check side by side, with one VirtPilot under all of them that nothing restarted. Section 27 is that check, and nobody had done it before.

- **After 71 minutes VirtPilot held 1,009 MB, and its list of storage directories took 3 to 14 seconds.** Checking a password takes 16 MB in one of its 64 threads for files, glibc gives each thread a store of its own, and what has been in one stays there. New in 2.18.0, with those threads. Every pass until then had restarted VirtPilot between its suites, so none saw it. They share two stores now: 319 MB at the most in 58 minutes of the same, and level at the end. A hundred sign-ins on a host with three CPUs took the released version from 135 to 533 MB, and this one from 88 to 152.
- **Two suites that had been whole on every other host were red on this one: a copy had taken its source's address.** Its network was from 2.17.0 and hadn't started again since, so its DHCP server still went by what a guest calls itself, and a copy calls itself what its source does. VirtPilot's own seeds have the guest ask by its network card, which eight of the nine starter images take up and Arch's doesn't. So it takes an Arch VM, or one without a seed, from an ISO or `virt-install`. A network can't be changed under running VMs, and a LAN's server isn't VirtPilot's, so the copy's result says it, with a command that puts it right (17.7: 43 checks, one with each image).
- The check of that command found the next: a VM with two leases was shown with the older one, in Lock IP and new forwards too. Since 2.16.0.
- **A red line that was the suites' own doing led to what deleting a VM leaves.** `virt-install` in one of them had made a storage pool of a folder that another one used, so a file went that should have stayed. Reading on from there: `virsh undefine --storage` takes the VM away first, and ends as failed if one of its disks can't go. VirtPilot then said that deleting had failed and did no more, and the VM's forwards, firewall, locked address and backup schedule stayed. In every version so far. And a disk that was left on purpose was named to nobody. 6 of 14 checks before, all of them now (5.5, item 11).
- **That code, read once more before the commit, had a worse one in it, and that is an old one too:** the question whether another VM has a disk was only asked of disks given by their path. Terraform's libvirt provider gives every disk by pool and volume, so deleting such a VM took a disk that another one had too, or the base image that others are built on. A review by somebody who hadn't written it found the same by itself, and with it: disks left without a word where their storage was away or a snapshot was `virsh`'s, an ISO of VirtPilot's deleted for having been a VM's hard disk, and that the new code refused to delete a VM for sharing a device with another one, though nothing would have happened to that. Nothing outside a VM's own folders refuses its deletion now. What another VM needs stays, and every file that stays is named (50 checks). A VM made the way that provider makes it, started, backed up and taken apart from VirtPilot for the first time: 45 checks (5.5, item 12).
- **What else can a copy not share with its source?** 13 VMs with something in them that only one on a host can have, each cloned and started beside the clone: 6 of them didn't, or couldn't be cloned at all. Now all do (5.5, item 13). Read again after that, the first cure took a tap device's name from a VM that was restored after it had been deleted, when nobody else has it any more; 2.18.4 gave it back. So a copy is without only what another VM here has (54 checks).
- The command that gives a copy a machine ID of its own did nothing where D-Bus keeps that ID in a file of its own, as on many a Debian: `systemd-machine-id-setup` takes it from there. Tried in copies of eight distributions, two of them with that file as well: 42 checks. Not in a new VM: during its first boot the same program says "Reusing machine ID" and changes nothing.
- That answer, like the one of a clone, has something for somebody to do in it, and was gone after 15 seconds.
- **The pass on the finished version had five red lines that the one before hadn't, on the shares that are mounted on use.** They were mounted each time in a tenth of a second, and VirtPilot said that it had failed. It keeps a share's answer for two seconds, and the suite had taken the share off by hand within those, as another one had just looked at it. Asking is what has it mounted, so a good answer from before doesn't count once it is off (21, item 13). Since 2.18.3, and by itself only where autofs is told not to count a look as use (`strictexpire`): 27 of 125 looks within 45 seconds there said that it isn't mounted, and none of 134 as autofs comes. Now none of 142, though the share was taken off 15 times in them.
- A VM's Live charts went on from the last visit, with a line across the time between. Found by reading everything that VirtPilot keeps in memory.
- **A second review of the code that deletes, on a host of its own, found that it had taken on three ways to delete too much that 2.18.4 hasn't:** a copy that somebody had made of a snapshot's file, by its name; the newest data of a disk that the VM only had while it ran; and the UEFI variables of a VM that shares them. And it kept silent about a file in the VM's own folder that it can't delete. 6 of 18 checks before, all of them now. It also found older ones, which 2.18.5 doesn't touch: they come next.

The whole pass, on the build before the last of these fixes: 70 suites, 2,115 of 2,120 checks, the five being that share. On the finished one: 71 suites, 2,164 of 2,164. One VirtPilot ran under the first 54 minutes of it, with between 92 and 422 MB, half of the time under 260 MB, and level at the end.

### 2027-01-01 — what the last look at the host after 2.18.3 found, and 2.18.4 puts right (bp7)

With 2.18.3 out and every VM deleted, `dhcp-reservations.json` still had eight entries, two for each run of the check that makes one of everything: addresses locked with Lock IP whose VMs were gone. Only an address with a forward on it was ever given back, in every version so far. That check had passed over it, as the file wasn't on its list, so 5.4 lists every record there is now. Reading on from there:

- A lock went with the last forward to its VM, and nothing could undo one.
- The Logs page said "every action", and 22 of the 74 routes that change something wrote nothing, a backup's and a template's deletion among them. Port forwards were filed under internal IDs, and five kinds of entries showed their internal name. Section 25 is the check: 51 on the server, and 33 for locks and records.
- With every record compared to what there is, `vm-metadata.json` still had three VMs that `virsh` had undefined, each with its guest's password (encrypted), although the disks they left had been deleted on the Storage page.
- Then a review of all this by somebody who hadn't written it, before the commit. The pass that frees old addresses and the one that brings networks from before 2.18.0 up to date started at the same moment, and the second could write the address back that the first had just freed: by chance not once in twelve starts, and six times in six with the service's own `virsh net-define` slowed by two seconds. Since then not once in six of those. An address was dropped although its NIC was on a VM defined again under another UUID, or although libvirt had only not been given its definitions back. A password with an `@` in it, in the address of a download, would have been in Logs in part. All put right, with the checks in section 11 (35).
- Two older ones came with it: a wrong `ENCRYPTION_KEY` emptied every stored password at the next change to any VM, and an address that libvirt keeps without a record here made Lock IP and forwards fail. A second look at the key found more of it: Reveal and Copy did nothing and gave no reason, backups, clones and VMs restored as new were made without a password, and adding a NIC emptied that VM's. Of the 18 checks on it now, the build before passed 9.
- An address given to another VM's forward stayed on the deleted VM's record until the next start, and an entry for Logs whose words couldn't be put together would have turned a request that had gone through into a 500. Both new in this version, and both found by reading it once more.
- **The starter set, all nine images with each firmware they have a loader for** (3.5, 26 checks). In an Alpine VM the user couldn't become root: no `sudo` in the image, and no rule for its `doas`. What booting them doesn't show is their dates, so those were looked up: openSUSE Leap 15.6 had had no updates since 30 April and Alpine 3.21 none since 1 November.
- `cloud-init status --wait` ended with 2 in most of the eight distributions, for `chpasswd: list:`, which cloud-init has called deprecated since 22.2 and means to drop in 2027. Guests get a SHA-512 hash now (`lib/sha512crypt.ts`, the same as openssl's for 300 random passwords). cloud-init 19.4 and 20.4 take it too, and a guest's rules for passwords can't refuse it: 12 checks.
- One of those was on Debian 11's `genericcloud` image, which came up without an address and with nobody in it. Its kernel has no driver for SATA, where the seed was, and Debian 12's hasn't either. Ubuntu's minimal images for 22.04 and 24.04 load theirs after cloud-init has looked. In every version so far; the starter set has no such image. The seed is on virtio-scsi as well now (3.6): 25 checks on 17 other images, and 8 on what a second drive might upset.
- Without a password, which the wizard allows, nobody got into an Alpine VM, key or not: its sshd refuses an account with `!` for a password. Rocky's user had an empty one.
- **Reviewed again by the same eyes, when that was done.** A clone of a clone made with "own identity" off came up as its source, by name and password, while VirtPilot showed the new ones: with no seed in the source's drive there was nothing to put the new one in place of. The same with a seed that had been ejected, and with a backup from a host with another data folder. So clones of that kind were booted, for the first time: until then only their definitions had been looked at, here as in 17.4. On Debian, Ubuntu 24.04 and Arch they had no network at all. Both in every version so far. 88 checks on 22 images, all nine of the starter set among them, and 30 with two NICs, fixed addresses and a disc in every drive. Of the first 30 of those, the build before passed 10.
- From the same review: told not to lock a password that isn't there, cloud-init warns from 24.3 on, so VMs without one still ended with 2; a template made from a VM whose user had a password let nobody in when used without one, as cloud-init locks the old one (`!$6$...`), and Alpine's sshd again; passwords of 257 to 511 bytes were taken, and Alpine's `crypt` takes 256. 3.5, item 5 is the check.
- And a third time, over those fixes, with six versions of cloud-init and the packages of ten distributions in containers, and 48 odd definitions. The seed for the network alone runs no module in any of them. What came up: VMs made without a password before this version have an empty one on Rocky, AlmaLinux and Fedora, and a clone kept it; `sudo` was given as a list, a warning before cloud-init 24.2, so images from before that still ended with 2; the dialog promised a new address where one is set inside the guest; a VM with a password of more than 256 bytes on record couldn't be cloned any more, and one typed for a clone was refused only after its disks had been copied; libvirt refused a clone whose source has its seed on USB, as no drive there may be empty, and one where an address written by hand was where the new drive went.
- Its last look was at how those had been put right, and two of them weren't. The clone of a Rocky VM without a password still had an empty one: 2.18.3 left it stored as a hash, and the check had made its "VM from before" with `passwd -d`, which leaves the field empty. An old state has to be made the way the old version made it. And with the drive on USB gone from libvirt's record of a snapshot too, going back to it ended half done, as a record has to go on having as many drives: the disk was at the snapshot, and the VM was off. Ejecting a disc on USB, tried along with it, had never worked while the VM runs, as QEMU refuses it, and a VM whose disc was ejected while it was off didn't start again without another one. The first answer to that was to take the drive away with its disc, and the reviewer found what it broke: with the VM off, nothing could be put in after an eject, which 2.18.3 could do. So the drive stays, empty and on SATA. From the same look: an empty password that had expired was taken for none, and a drive on USB in one of a VM's two definitions and on SATA in the other couldn't be emptied. Booting copies of such a VM found one more: where the field had been empty it was put right, but not its date, so nobody got in with the key either. All of it on booted VMs now: 114 checks (3.5, item 5) and 99 (10, item 10).
- While those were checked, five suites stopped at once: deleting a snapshot of a running VM never ended. libvirt had stopped sending events, for everybody, and `virsh --wait` waits for one although it sees the job at 100 %. Its own fix is of November 2026 (12.10), and Ubuntu 24.04 has 10.0. VirtPilot looks for itself now (`goOnBelow`): with that libvirt kept in its state, 232 checks on snapshots, backups and clones passed. Reviewed on its own after that, with writes, pauses, kills and full disks in the middle of merges: no data lost in any. libvirt turning the last step away once left the job running, and such a job kept the disk from being grown, in every version so far (10, item 12).

- **That pass was the first to run more than 64 VMs at once, and the 65th didn't start.** QEMU said "failed to create linux AIO context": the host's whole allowance of them was used up, by 1024 for each running VM. In every version so far, with any amount of memory free. 5.6 is the check, with 100 VMs beside 50 others.
- With that many, the Devices page took 3.8 seconds for each refresh, and so it had with fewer: it searched the kernel's whole log every time, 126,000 lines after a day of starting VMs. 0.45 now.
- **Now and then an Ubuntu 26.04 guest of these passes had warned that it couldn't rename its network card** ("[busy]"). The cause: its boot image asks for an address by itself, and where it has one before cloud-init gets to run, the card keeps the name `enp1s0`, while everything that was written for it says `eth0`. libvirt's `dnsmasq` pings an address for three seconds before it first gives it out, which hid this nearly every time. With a DHCP server that doesn't, as on many a LAN, it was nearly every time: mostly between 74 and 165 seconds to the first login, and 3 of 6 VMs came up at an address from that server in place of the fixed one they were given. In every version since 26.04 came out, and no check had a LAN with a DHCP server on it. 5.7 is that LAN: all nine starter images on it, and 26.04 with all that a VM goes through. The first cure told the guest its NICs' names beforehand, and passed all of that, until a clone whose NICs are listed in another order than they have on the bus showed that udev can't swap two names. The second had the boot image leave the VM's NICs alone, and passed that too, until a reviewer added a NIC: what gives one like that its address in the running guest is the same file that asks at boot, and dracut writes it only where there is no other. So now it is that file, with one line more that has the address dropped in time. Its first run also had Arch without SSH, which waits for the time from the internet, and that LAN had no way out.
- **And still one new 26.04 VM in some 120 let nobody in for two minutes,** in the pass that was to be the last. That one line wasn't enough: where the DHCP server's answer comes within the last few milliseconds of the boot image, networkd has asked the kernel for the address, is told to stop before the kernel has said yes, and forgets about it. With networkd alone, stopped within 12 ms of the answer, the address stayed in 168 of 300 tries (systemd 259.9; 259.10 has it right). libvirt's `dnsmasq` skips its ping now and then when it has a dozen new VMs to answer, which is how the pass met it. Now the file doesn't count in the boot image, which has no name yet and calls itself `localhost`, so nothing asks for an address there at all. Of the 170 VMs started to catch it, with answers aimed at that moment, one was late for another reason: `multipathd` in Ubuntu's boot image had spun for 90 seconds instead of stopping, until systemd killed it.
- **Every host until then had been a fresh Ubuntu in English.** On one set up the way security baselines ask for, the public installer stopped after two minutes: NodeSource's key was written with root's umask of 077, so apt's own user couldn't read it. Run again, it stopped at once, at the source it had left. Without IPv6 it then stopped at nginx, whose package comes with a site that listens on `[::]:80`. With `ufw` on and the host in German, its `Status: Aktiv` wasn't taken for active, and the dashboard's port stayed shut. And on a host with a website, whose files are in nginx's default site more often than not, that site was switched off as if it were the package's welcome page. All in every version with that installer. 26 is those hosts.
- Two more of them came out of taking VirtPilot off again. Beside Docker's rules the uninstaller left VMs' chains and forwards in force, in 251 of 300 tries: it asked with `iptables-save | grep -q`, which stops reading at the first match, and what then can't write any more fails the whole test. The same way it could delete a disk that it had just said would stay, as another is built on it (1 to 5 in 500). CI looks for that now.
- **On a host with NetworkManager a bridge lost its card after every restart,** and for good where that LAN has a DHCP server: NetworkManager asks for an address on every card with a cable in it, and takes one off its bridge to do so. In every version with managed bridges; README had said only that it might.
- That host has Ubuntu's newer kernel, as Ubuntu Desktop does, and there a VXLAN worked while the page said it was down, and refused every change of its remote hosts. `ip -d link show type vxlan` crashes on it: Ubuntu's own addition to that program takes a number from the kernel (35 on 7.0) and looks it up in a table that ends at 33.
- **What tells NetworkManager to leave a card alone was read by somebody who hadn't written it before it was released, who found three ways in which it could have cut a host off:** a record from an old version that names the host's own bridge; a card given by its name, which is another one's once a card has been added to the host; and the host's own card, taken once its DHCP server had been silent for three minutes, as NetworkManager calls that disconnected too. All three are in 26, item 7. Tried again with the DHCP server left off by mistake, they showed one more: the command that the page gives to free such a card was refused in just that state. Whatever a message tells people to run is run by the check now, in every state that it is shown in. And with networking switched off, NetworkManager calls every card unmanaged, the host's own too, which would have been taken for let go.
- **Files had only ever been sent and fetched over the API here, never from the pages.** Done there, the second of two downloads from a URL took the first one's place: that one went on unseen, and when it failed nobody was told. The page kept one of them, in the browser's memory. Now it asks the server what is on its way.
- A host with 2 GB of memory builds VirtPilot with 500 MB to spare. And Firefox 162 and WebKit 27.2 show nothing that Chromium doesn't: 80 pages, 264 dialogs, 32 actions, 27 checks of the consoles, and 40 of files sent and fetched in each.
- **The last pass had three red lines, all VMs made from Alpine 3.21:** they had an address and let nobody in. 2.18.4 puts a second drive with the seed into every VM, so that was looked at first, and it wasn't that. 560 more such VMs brought none. Plain QEMU without VirtPilot did, once in some 700 starts, and that guest's console ended between two services. OpenRC notes the number of a service it has started only after the kernel may already have told it that the service has ended, and then waits for it for ever. With the host's CPUs taken twice over it happens about once in 1,000 services, and a start has some 25 of them. 3.5, item 6.

The whole pass: 85 suites, 2,571 of 2,574 checks. The other three were the VMs of Alpine 3.21 above, and both suites were whole when they ran again. So were those for networks, VXLANs, files and templates, and the LAN of 5.7, on what was then released.

Measured: a power cut 1.25 to 1.75 s into a UEFI boot costs the next start some 85 s, at 100 % CPU, as the firmware finds a variable half written and rewrites its whole store. The guest comes up by itself. CentOS's `...GenericCloud-x86_64-10-latest...` answers 502, and so does 9's; the same names without that first `x86_64-` are there. A lease outlives its VM, by up to an hour: 253 VMs made and deleted within one on a /24 leave the next without an address, as a long run of these checks found out. Give them back in between, with a DHCPRELEASE for each to the bridge's address.

### 2026-12-31 — v2.18.2 as released, and what 2.18.3 puts right (bp7)

- **2.18.1's button**, against GitHub, five VMs on the host: 79 s, 25 s of them systemd's own `daemon-reload` beside Ubuntu's `fwupd-refresh`; the forwarded port answered 87 of 88 times; 29/29 afterwards. **2.18.2's uninstaller**: five VMs in 29 s, every file on the iSCSI and the NFS volume still there. **The public one-liner** on the empty host: 103 s, smoke test 10/10.
- Then the first six VMs on that new host, made at the same moment: two were never answered. Each had started `ssh-keygen` for the host's own key, and the second waited to be asked whether to overwrite the first (`t-first` 0/3, 23/23 on the fix). In every version so far, and only ever with the first VMs of a host.
- **2.18.0 had shut out what it couldn't look at itself.** The whole pass, run once more, had one red line: a VM of another tool, whose files were root's alone. Every disk that virt-manager or `virt-install` makes is like that while its VM is off, and 2.18.0 to 2.18.2 didn't start one. The suite had one all along, but with files anybody could read. 5.5 is the check now: 126 checks on seven kinds of VM, and 47 on three that `virt-install` itself made.
- So all 295 refusals added since 2.17.0 were read again for others of that kind, and there were five: shares mounted on use, file systems without figures, a wide route into a tunnel, a disc the VM can do without, and qcow2 disks that are no files. Built for real (autofs and a systemd automount on NFS, a FUSE file system without `statfs`, a WireGuard device, a pool's volume, an LVM volume): 45 of 83 checks before, 95 of 95 after. Items 9 and 10 of 5.5, 13 and 14 of section 21, and the tunnel in section 11.
- A new NAT network could be put on the range of one of libvirt's that was stopped but set to start with the host: only one of the two came back.

Measured: libvirt 10.0 snapshots a disk named by pool and volume, off and running, and an external snapshot turns it into a file in the definition. With AppArmor such a VM can't be started a second time by libvirt itself, as `virt-aa-helper` doesn't look the volume up. `virsh domblkinfo` of one that is off says "missing storage backend for 'volume' storage"; `vol-info` knows. autofs binds a local folder in place of NFS from the same host, unless told `nobind`.

### 2026-12-31 — v2.18.1 as released, and what 2.18.2 puts right (bp7)

- **2.18.0's own button**, against GitHub, with the same five VMs: 52 s to "Upgrade complete", the first line on the page 0.6 s after the press, the forwarded port answered 40 of 40 times meanwhile, then 29/29 as after 2.17.0's.
- Clearing up afterwards, VirtPilot refused to delete both templates: disks that VMs of an installation before had left on the iSCSI volume were built on files of those names. Right to notice, but it said "Delete that VM first" of a VM the host has never had, and there was no way past it. Two hosts with one NFS folder and a starter template each would have had the same for good, and the check on two hosts for 2.18.0 had counted that refusal as a pass. Item 12 of section 21 is that case now, 25/25 with the volume mounted and away, and its dialogs were gone through in both themes at 1440 and 390 px.

### 2026-12-31 — v2.18.0 as released, and what 2.18.1 puts right (bp7 and two hosts nested on it)

After CI was green and the release was out, with nothing of the working copy left on any of them:

- **The button of a released 2.17.0**, pressed in Chromium, against GitHub. Nested: 78 s from the press to "Upgrade complete", Node.js 20 to 24, the tree at the tag with nothing changed in it, the same QEMU processes, 295 modules in the boot image. Bare metal, with five VMs on it (one holding `3b:00.1`, one on iSCSI with a forward and a firewall, UEFI and BIOS ones with snapshots, one off) and a backup: 61 s, the forwarded port answered each of the 45 times it was asked meanwhile, then 29/29: no guest had noticed, snapshots of 2.17.0 went back and could be deleted, its backup verified, the VM that was off booted.
- **With two-factor on**, as the release notes say: that button is refused, `sudo bash update.sh` does it (77 s), the session stays good and so does the authenticator (9/9).
- **The public one-liner** on hosts with no Node.js: nested 143 s, bare metal 109 s, smoke test 10/10 on both.
- **The released uninstaller**, `--purge-deps --remove-install-dir`: 27 VMs in 49 s with an iSCSI and an NFS volume mounted, every file on both still there. Nested, with the backups on a volume of their own: uninstalled, installed again, and the backup was listed, verified and restored into a VM that boots (6/6).

Found that way, all in `uninstall.sh`: libvirt's `default` network stayed up after libvirt had gone (Debian's package doesn't stop it); the passthrough unit was deleted without being stopped, so systemd called it active, after a new install too; and nothing said that `--purge-deps` leaves Node.js. Fixed in 2.18.1 and run on bare metal before it was pushed. `/etc/nginx` staying is on purpose: purging `nginx-common` runs `rm -rf /etc/nginx`.

CI found one more, between the push and the release: a new unit test passed as root only.

### 2026-12-31 — v2.18.0 (bp7, bare metal, owner's test server)

Ubuntu 24.04.4 (6.8.0-163), 2× Xeon Silver 4114, 251 GB, a BlueField-3 with its SoC management function at `3b:00.1`, reached over SSH only. v2.17.0 was installed with the one-liner and tested first, whole, and everything found on it was then run again on the fix. For storage: LVM volumes exported over loopback, iSCSI with two paths and multipath in front, NFS (v3 and v4.2, `root_squash`, `no_root_squash`, `all_squash`) and SMB 3.1.1, each cut off with a timed firewall rule. No remote array was to hand, and no GPU: section 18.4 wasn't run. Two Ubuntu 24.04 VMs on it, with nested KVM, stood in for hosts that may break.

**What 2.17.0 did.** The basics held: install, lifecycle on UEFI, BIOS and Secure Boot with a vTPM, consoles 25/25, passthrough of `3b:00.1` 22/22 and hot-plug 5/5, VXLAN records 14/14, one path of two lost 6/6, a real in-app upgrade from 2.16.7 11/11. Around them, some 160 findings, those of two review passes on the fix itself included, of which the worst:

- **"Upgrade all" left hosts unable to boot.** apt ran as the service's child, inside its sandbox, where `/lib/modules` is empty: 54 real updates took the initramfs from 295 modules to 0, and the host, booted from SATA, stopped at "Gave up waiting for root file system device". The same host with the image from before boots. In every version from 1.21.0; seen on 2.7.1 too.
- **`uninstall.sh` emptied a volume mounted at `/var/lib/virtpilot/backups`**, 5 files to 0, then said it had removed the folder.
- Data lost by ordinary clicks: a disk added after one was detached (wrote over a file in use), a snapshot's name used again, a template deleted under its VMs, a BIOS VM's disk moved from under its snapshots, "keep its disks" with snapshots.
- A port forward for 22 or 3001 accepted: this run lost the server that way and got back in through a guest.
- One NFS server not answering stopped the whole dashboard (1/9). A volume not mounted read as empty and healthy (13/16).
- Deleting a BIOS VM's snapshot after one of its disks had been detached crashed libvirtd.
- Two hosts with one backup folder: each deleted the other's backups by its own settings, the last good one of a VM too.

**On the fix**, every suite in full: 68 scripts, 1,625 checks, none of them failing. Two real reboots with a device passed through and VMs on iSCSI and NFS, the second with both servers off: listening 2.2 s after its start (33 s before), and the VMs on them started by themselves minutes later, when the servers came back. The fix's own "Upgrade all" on the same kind of host: 60 packages with a new kernel, 295 modules, boots from SATA; with its power cut early and halfway, "Finish upgrade" and `update.sh` each repair it. `update.sh` finds and repairs an image broken by 2.17.0. From 2.7.1 with 2.7.1's own button: its page gives up after 90 s while SQLite is being compiled for Node.js 20, the upgrade is done after 2 min 52 s, the new version then repairs the image by itself and "Finish upgrade" does the rest. Uninstalled five times (a volume inside the data folder, that folder a link, names with a tab and accents, a share that doesn't answer) and installed again: nothing of VirtPilot's left, nothing else touched, backups on the kept volume restored to VMs that start. Node.js 20 to 24 with one restart, and staying on 20 with NodeSource out of reach. With `virtpilot.db` damaged and moved away, all six disks on two directories are found again (none of five before), and another host's VM on the same volume isn't. Two hosts with one NFS folder between them: a download survives the other's restart, each sweeps up only after itself, and neither clears out the other's backups. The production build in a browser at 390 to 1440 px: 80 pages, 240 dialog flows, 23 actions and 27 console checks with nothing to report.

Measured on the way, and worth knowing:

- An iSCSI volume that loses every path for longer than multipath waits (75 s with LIO's defaults) has its file system shut down, and `/proc/mounts` goes on saying `rw`. Only a file opened past the cache tells.
- libvirt keeps a file's former owner in a `trusted.*` attribute, which NFS can't hold, so with `no_root_squash` a stopped VM's disks end up `root:root`.
- libvirt runs `qemu-img` as root for a stopped VM's internal snapshots: on `root_squash` it says "deleted" and the snapshot stays.
- libvirt answers nobody at boot until every autostart VM has been tried: a minute with a device passed through, two with an iSCSI server that isn't there.
- `virsh blockcommit` and `snapshot-delete` rewrite the parents of later snapshots wrongly; the records have to be redefined.
- libvirt 10.0, `virsh snapshot-delete` of an internal snapshot with the VM running: refuses once the disc in the CD drive is another one, crashes libvirtd (SIGSEGV) once a disk has been detached, and says "deleted" with a raw disk on the VM although QEMU refused.
- The definition kept with saved memory has a cached backing chain one level deep, so after a snapshot of a running VM a plain `virsh start` fails on the template. `virsh managedsave-define` is broken on 10.0 ("Bad file descriptor"); `virsh restore <the save file> --xml` works.
- `virsh destroy` of a VM whose disk is on NFS without an answer waits for ever, and `virsh list` with it.
- After a power cut in the middle of apt, `apt-get -s upgrade` says "0 upgraded ... 55 not fully installed or removed" and exits 0, while apt itself refuses to do anything. The fsck at the next boot can cost `/boot` its mount.
- The SMB client of 6.8.0-163 never finishes a writeback that a 21 s outage interrupted. QEMU stays in state D until the host restarts.
- `systemctl is-active` says "activating" (exit 3) for a oneshot unit for as long as it runs, and `--collect` forgets a failed one at once.

Test traps: never test a forward on 22 or 3001. A guest stopped seconds after its first boot loses its SSH host keys: `cloud-init status --wait; sync` first. `GET /api/system/upgrade` starts an upgrade, so a page crawler must refuse it. The field in a firewall rule is `portRange`: a suite that says `port` tests nothing. After a reboot, wait for a new `boot_id`. A process left in the background holds the pipe it was started with: a script that hangs only when piped has one.

Not covered: a GPU, a remote array, Fibre Channel, `arping` on a LAN with a real router (it would have meant putting the only uplink on a bridge).

### 2026-11-02 — v2.17.0 (the local rig, a disposable QA host, then callisto3-test1)

The local rig (libvirt 11.3, nft 1.1.3, TCG guests), through the API with real libvirt, iptables and nftables, on the final code: `test-fw-sync.mjs` 68/68 (restart restore from the file, a 2.16.7 hash with and without a draft, the kernel's copy of rules from before, Apply in one step under a 5 ms watch, every routed NIC, a new address, forged ARP and made-up leases taking nothing off, a real other VM's lease taking an address off, a forward's address never off, emptied chains and half pairs put back, a VM gone and back, Apply with the VM off), `test-revert-rename-move.mjs` 59/59, `test-pool-snat.mjs` 32/32, `test-hook.mjs` 13/13 (the shell hook as root in a namespace on the backend's files: tap mapped, no disk target, host addresses, mark, chains, idempotent, a tap name taken by a VM with no firewall, other events, no table), `test-holds.mjs` 87/87, `test-readpath.mjs` 74/74, `test-vxlan-byname.mjs` 130/130, `test-nat-delete.mjs` 51/51, `test-long-names.mjs` 30/30, and 490 unit tests. Test VMs need `<rom enabled='no'/>` on their NICs, or iPXE takes a lease and that, not the address the test sets, is what counts; and a MAC byte of their own each run, as dnsmasq keeps a gone MAC's lease for an hour.

In throwaway namespaces with a host doing NAT, port forwards, a LAN and an attacker guest, with real traffic: routed traffic filtered at the tap both ways, including from an address the host doesn't know; forwards in; the host to the guest and the guest to the host left alone; a hairpin through the host blocked; a forged first frame of a connection (claimed source, sent to a third port) not counted as established; DHCP's ports carrying nothing unicast; a 4000-byte UDP datagram whole across the bridge and through a forward; a forged lone fragment blocked both ways; a connection open before the first Apply kept by the `conntrack -U` re-mark, and stalled without it. Ubuntu 24.04's own `nft` 1.0.9 (from the archive) loads, reloads, lists and removes every kind of generated rule.

On a disposable Ubuntu 24.04 VM on callisto3-test1 (nested KVM, real `bootstrap.sh` install of 2.16.7, libvirt 10.0, real KVM guests, AppArmor enforcing), on the code before the last two review passes: an upgrade from 2.16.7 kept the firewall and settled; two real reboots watched from outside every half second, 188 probes, the filtered port never answered; a forward on a second NIC answering with no policy routing, the guest logging the gateway and the firewall seeing the real client; a new address by `ip addr` (10 s) and by a real DHCP lease; Remove NIC with a guest that let go; a memory snapshot reverted onto a deleted network with its memory and the NIC in the guest; a pool remembering a stopped guest's address through its agent; across a bridge, 38/38 with a LAN namespace on an OS bridge, other VMs on the NAT network and a VXLAN, broadcast-MAC frames, IPv6, guest VLAN tags and NAT with bridge connection tracking (11.3 to 10.6 Gbit/s between guests); the libvirt hook under AppArmor putting a VM's tap in the filter within 0.5 s of QEMU starting at boot, 2 s without it. callisto3-test1 stopped answering at about 07:12 UTC, before the final code could be run there; the final design was proved in namespaces and on the rig instead.

Found by five review passes, each measured: a guest's own ARP or MAC change taking its firewall off, or a neighbour's; unattended extension to more NICs opening and cutting traffic at upgrade; Apply narrowing to what it could read; a disk move or revert able to lose data; emptied chains read as in force; a pass restoring from a stale read; an upgrade putting a saved draft in force; a guest forging a connection's first frame on a bridge; a hairpin through the host around a VXLAN VM's rules; a double move deleting both copies; lone fragments through a default of drop (from an earlier review's own suggestion); ICMP errors for connections a VM let in dropped; the first Apply cutting open connections; the hook copying a root-only file into the journal; DHCP as a channel; and an IPv6 source claiming the host's address, global or link-local, passing. All fixed and re-measured.

### 2026-11-01 — v2.16.7 (the local rig, then callisto3-test1)

The local rig (libvirt 11.3, TCG guests), through the API and the real pages: `test-holds.mjs` 87/87, among them addresses held by a namespace on the bridge, a slow or failing `virsh define` for VMs on their way, overlapping forward changes and a row for a VM that never arrived. On the 2.16.6 code the first version failed 19 checks across the pool and holds sections and stopped at the first forward. Regressions: 74/74, 131/131, 51/51, 30/30, unit 444.

The release itself: a real in-app upgrade on callisto3-test1 (libvirt 10.0) from 2.16.6 in 48 s, which installed `iputils-arping` (`cap_net_raw=ep`). Demo VMs not restarted. On the released build, with KVM guests and traffic from outside the host to a web server in the guest, 58/58. Deny-all with a forward on each NIC: both drop, an allow rule opens both, an allow default with one drop rule leaves both answering. Jumps put by hand only on the second NIC's address, as 2.7.0 to 2.16.4 left them: the first NIC answers from outside, the other drops; a restart closes the first and opens nothing. Jumps only on the first, as 2.16.5 left them: the second answers, and a restart filters it. A forward on a second NIC only answers at all with policy routing in the guest, as replies otherwise leave by the first NIC and libvirt refuses them. A guest that set its own address on a pool with no host address on its bridge: Add NIC refused in 0.35 s naming the VM, a free address taken in 1.3 s, and with qemu-guest-agent the pool stops offering it. A further 10/10: Remove NIC on a running guest takes its address off the firewall, and a network is held while a real clone copies, with the dialog's list showing it. Regressions on that build: 70/70, 6/6, 23/23, and 12/12 for an OS bridge's record with `default` on `virbr0` and a network in bridge mode.

Found by three review passes and not by any test until then, each a fault of this work: `getVmInfo` throwing on a NIC read let a restore replace a running VM's disks and a disk move leave a VM unable to start (2.16.6); moving a firewall back unattended would have opened a filtered forward to the world (never released); 2.16.5's firewall on one NIC let a forward on another go around it (released in 2.16.5, closed here); and "In force on" claimed rules filter a bridged NIC, which they don't without `br_netfilter`. Measured there: two VMs created at once on the old allocation file gave one address to both, and sometimes erased other pools' rows.

Not tested: a real host reboot, as it would stop the demo VMs. The chains were deleted by hand and the backend restarted, which is what a reboot leaves. An `arping` on a real LAN with a real router. A guest with a hung agent. A failed read of FORWARD was only run by a reviewer, against fakes.

Not fixed. **Nothing restores a VM's firewall after a host restart**: only Apply makes chains. The tab now says so. A firewall on a bridged NIC filters nothing without `br_netfilter`: the tab now says so. Other routed NICs with no forward aren't covered. A new DHCP address leaves the firewall behind until Apply. Remove NIC with a guest that hasn't let go leaves the jump until Apply. A snapshot revert can bring back a NIC on a deleted network. A disk move redefines XML read before its copy. A stopped guest, or one slower than a second to answer ARP, can't be seen by a pool.

### 2026-11-01 — v2.16.6 (the local rig, then callisto3-test1)

`test-readpath.mjs` 74/74 through a `virsh` wrapper that counts processes and fails `domiflist` or `dominfo` on demand: every guard refuses or carries on as it should, and a stopped VM's disk move rewrites its XML with the NIC read failing. On the 2.16.5 code its first section failed 9 of 13. Processes per read, four VMs, two running: VM list 49 to 4 (2.06 s to 0.19 s), a VM's page 11 to 9, addresses 7 to 3, connected 8 to 2. With 254 VMs, across the batch's 200-command boundary: VM list 5 processes, 1.7 s, every row right; connected 3, 0.67 s. Regressions: 131/131, 51/51, 30/30.

The release: a real in-app upgrade on callisto3-test1 (libvirt 10.0) from 2.16.5 in 43 s, VM list 0.81 s to 0.31 s with two VMs. On that build 70/70, 6/6, 23/23, and 12/12 for an OS bridge's record with `default` on `virbr0` and a network in bridge mode.

### 2026-11-01 — v2.16.5 (the local rig, then callisto3-test1)

Section 19's new checks on the local rig (libvirt 11.3, TCG guests): 131/131 through the API and the real pages, among them NICs by name, stopped and running, one in only the saved or only the live definition, a MAC on a different network in each, a libvirt network in bridge mode, a stale firewall, a forward on a second NIC, another VM's lease on the lowest address, a paused VM across a rebuilt bridge, and a VM with a space in its name. On the code before the fix the first version of that suite failed 26 of 48. Real 63-character names on the pages and dialogs they land on: 30/30, after 9 failures on the code before the fix. Section 11 again: 51/51. VXLAN table at 1024 with the longest values allowed, served by intercepting the API: 785/702 before, 702/702 after, 667 at its narrowest.

The release itself: a real in-app upgrade on callisto3-test1 (libvirt 10.0) from 2.16.4 in 43 s, with VMs running (not restarted, their uptime rose from 43056 to 43331 s across everything here). On the released build, with a KVM guest attached by name under the MAC cloud-init knows: a real lease and the network's MTU, full-size pings before and after `ip link delete vpbr<ID>`, removed while running with the guest answering, a NIC saved for the next start, one plugged in until then with its rate limit reading back, a clone of the running VM with one of each, and the firewall jumps staying put across a forward on another NIC and a backend restart: 69/70, the failure being a bad check, which posted a forward for a MAC on a different network. The check it was meant to be passed 6/6. Section 11's `t-nat.py`: 23/23. This server's real rows at 1024: NAT and bridge 702/702, VXLANs 702/702.

Found by three review passes and not by any test until then: a NIC saved with `--config` on a running VM passed the delete guard; `--persistent` half-succeeding on a one-sided NIC; a port forward moving the firewall off the NIC it filters (since 2.7.0), and my first fix for that leaving it behind when a reservation moved the same NIC; a forward landing on an address another VM holds by lease; a NIC on a libvirt network in bridge mode splitting into two rows; "next boot" promising what a reboot doesn't do. My first check of dialogs measured boxes and passed dialogs a screenshot showed were broken: measure text with a Range.

Not fixed: the API accepts a port forward for a MAC that isn't on that network, which is older, and the dashboard never offers it. An OS bridge's record whose bridge is owned by a libvirt network VirtPilot doesn't know: a VM on that network by name keeps the libvirt name on its Network tab, and Add NIC offers the bridge again. A guest on a static pool can hold an address the pool still offers, as VirtPilot can't see what a guest set itself. A VM in the moment of being created isn't seen by the delete guard yet.

### 2026-10-31 — v2.16.4 (the local rig, then callisto3-test1)

Section 11's new checks: 50/50 on the local rig (real libvirt, TCG VMs) through the API and the real dialog, among them a VM added while the dialog is open, a stranded port forward and a NIC attached by the network's name. Table widths with worst-case rows served by intercepting the API: NAT and bridge 987/702 before, fits after (679 minimum); VXLAN with ordinary rows fits, and 785/702 with an 8-digit ID, a long VM name and two remote hosts, which scrolls inside its panel with nothing clipped.

The release itself: a real in-app upgrade on callisto3-test1 from 2.16.3, with VMs running (not restarted). On the released build, 23/23: refused with a VM stopped or running, deleted with none and nothing left behind, an OS bridge's record deleted with a VM on it, which still starts. The dialog on a real network named its two VMs with Delete disabled, and both tables fit 702/702 at 1024.

Found by a reviewer and a design critic on the diff, not by any test until then: the dialog's own advice stranded a port forward, since removing a NIC left it behind with nothing to remove it by, and the network then couldn't be deleted. My "worst case" used a 13-character NIC name, though `enx` + MAC is 15. TanStack Query puts a failed query with no data back to pending on each poll, so `isLoading` alone keeps flipping: use `isLoading && !isFetched`. A disabled observer keeps the cache alive, so a dialog's answer needs `gcTime: 0`, or reopening shows the old one.

### 2026-10-31 — v2.16.3 (callisto3-test1, the same machine)

Section 20 in full on real interfaces, 8 VMs and 6 bridges at the largest. None of the spare NICs has a cable, so traffic went through veths into a network namespace holding a switch, `dnsmasq` and a gateway; `eno1`, `eno2` and `eno4` proved the attach and the flags on real devices.

The control first, on stock 2.16.0: a real reboot lost `vp2`, `vp3` and `vp4`, libvirt logged `Failed to autostart VM 'old-a': Cannot get interface MTU on 'vp2'` for both autostart VMs, and both NICs came back detached and down. It also showed a second bug: as created, the NIC was never up (`flags 0x1302`), so a VM on the bridge got no lease until `ip link set up` by hand.

- Upgrade alone on that broken host: 25/25, with leases through the NIC. Create and refusals: 31/31. Refused NICs (address, either family; default route, either family; another master; gone; old `public` record) and the hold and claim below: 59/59. Put back with VMs running: 31/31, among them `ip link del` and a restart between two passes, on a VXLAN too. Two real reboots on the fix with 6 bridges and 8 VMs: 23 + 23 each time, no complaint from libvirt.
- Boot race, real reboot: a network naming a NIC netplan now gives to the host by DHCP, with the server answering 60 s into the boot. Off the bridge throughout, the host got its address, `nicClaimed` was recorded, and the address worked (7/7).
- The NIC is on its bridge before the first VM has started: at 09:11:41, against 09:11:43 for the first `starting up`. The backend's first pass runs as soon as libvirt lets it start. A NIC netplan names waits 148 s (measured), by design.
- `networkctl reconfigure` takes a NIC off its master within 0.1 s, as `netplan apply` would. It goes back after the hold, and there is no tug of war.
- A VLAN on the NIC with an address on it passes with the parent on the bridge, and after a delete, which leaves the parent up. `uninstall.sh`'s loops, lifted by marker into a network namespace with `eno4` moved in: both bridges gone, the OS bridge `vp80`, `vp1abc`, `vpbr200` and `br0` kept, VLAN parent up, plain NIC down. A full uninstall wasn't run here, as it would delete the owner's VMs.

The release itself, last: on the real v2.16.2 from git, plain bridges made by that code (one with a NIC brought up by hand, one floating, one with its NIC left down) and VMs running on them. The real in-app upgrade to v2.16.3 took 145 s, with the hand-off to the pulled `update.sh`. `ping -i 0.2` through both bridges for the whole of it: 1336 of 1336 answered on each over 277 s, longest gap 0.21 s. Same `ifindex`, same ports, VM not restarted, the left-down NIC now up, each network defined and inactive with autostart. A plain bridge deleted before any boot left no bridge or network, and its NIC free and down. Then a real reboot: libvirt owned both bridges (`52:54:00` MAC, `disable_ipv6` 1), the NIC went on, autostart VMs came up with leases, 17/17, nothing from libvirt in the journal.

Found by two reviewers on the diff (14 findings, all confirmed by a third, all fixed) and not by any test until then: a NIC being configured could be taken just before its address arrived; `net-define` isn't idempotent, so a crash between define and write failed for ever; a restart between two passes left VMs off the network with a clean status; `uninstall.sh` matched by name and would have taken an OS bridge called `vp<N>`; a delete took down a NIC with the host's VLAN on it.

Test traps: `modprobe -r br_netfilter` also unloads `bridge`, deleting every bridge on the host (it took the owner's networks down for a few minutes, repaired without restarting a VM; set the sysctl back instead). `tsc -p tsconfig.json` in `packages/frontend` checks nothing, as that tsconfig only holds references: use `npm --workspace @virtpilot/frontend run typecheck`, which caught a syntax error. libvirt autostarts networks once per boot, so restarting it proves nothing about boot. `pkill -f` with a pattern that appears in your own ssh command line kills the session. networkd's DHCP client asks at about 62 s and 126 s, so a server back at 61 s isn't heard from for another minute.

Observed, not fixed (not this feature): at 1024 px the NAT and bridge table scrolls sideways once a static pool's "251 of 253 free" is in it, and names wrap at their hyphens. A NAT network can still be deleted with a VM on it. Both fixed in 2.16.4.

### 2026-10-31 — v2.16.0 (callisto3-test1, Supermicro bare metal, Xeon D-1541, 31 GB, a clean Ubuntu 24.04)

The owner's test server: kernel 6.8.0-147, libvirt 10.0, a public address and no firewall of its own, so whether
strangers can reach a VXLAN was tested for real. The second machine was the dev box, 52 ms away across the internet: a VTEP
in a network namespace. Guests: Ubuntu 24.04 cloud image on KVM, plus Alpine 3.20 and an e1000e NIC for the corners.
Section 19 passed in full, from a clean state, on the final code: 58 ID checks, 69 on VMs, 28 on VLANs, 79 on tunnels, 19
corner cases, 57 through the browser and 22 after a real reboot with autostart VMs and a remote host.

Measured, and shaping the design:

- `local 127.0.0.1` still binds `0.0.0.0:4789`, and an up device takes any frame with its ID: a crafted frame from the dev
  box landed on the VMs' bridge. A down device has no socket. Hence down with no remote hosts, and per-ID rules first.
- The kernel loads `vxlan` and `xt_u32` itself under the service's sandbox (ProtectKernelModules doesn't stop it), and
  `iptables-restore --noflush` under its ambient capabilities replaces the chain atomically. No sudo rule, no helper.
- Two VLAN tags pass the bridge at the tap's own MTU: its check allows one tag over, and the kernel holds the outer tag
  as metadata. Three don't. No tap needs a higher MTU than its guest. Over a tunnel a full-size tagged frame at MTU 1450 is
  1504 to 1508 bytes on the wire, so the default is 1442, which comes to exactly 1500 with two tags. In 160,128 outer
  packets during the tests: 0 fragments and none over 1500 bytes.
- Tagged TCP between two VMs on one host: about 20 Gb/s with 0 retransmits, for 802.1Q and for QinQ either way. Across the
  tunnel: 55 to 63 Mb/s, which is the route itself (raw TCP between the two machines measured 52 to 62 Mb/s).
- A no-address VXLAN at first boot: 3 s of wait-online on Ubuntu. On Alpine, whose renderer ignores `optional`, SSH came up
  after 95 s against 32 s, the DHCP client giving up. Worth it for the times something does answer, and the wizard says so.

Found and fixed on the way, by an independent code review after the suites were green (all in the 2.16.0 notes): firewall
rules on a VXLAN-only VM put FORWARD jumps above libvirt's isolation; the SSH console and Overview each had their own
first-ARP-row lookup; a failed `virsh net-list` read as no bridges and took tunnels down; Lock IP could reserve a different
address from the one on screen; a VM that failed to create kept its pool address, which then stopped the network being
deleted; a restarted libvirt network left running VMs off the bridge; every VM start waited on the network queue with no limit.

Test traps: a capture started over ssh with `&` holds the session open, so it was over before the frames were sent and
"not delivered" passed without proving anything; run it with nohup and no shared stdout. `ether proto 0x88a8` never matches on a
bridge because the outer tag is metadata; capture unfiltered. A VM holding both VLANs answers ARP across them and proves
nothing about isolation, and leftover addresses from an earlier suite made a cross-host ping answer from the wrong VM. `systemctl
reboot` can take a minute to bite, so wait for a new boot ID, not for ssh.

The release itself, after those suites: a real in-app upgrade from a clean v2.15.0 printed the hand-off to the pulled update.sh,
finished, and passed a 14-check smoke test (both kinds of ID, two VMs, a VLAN and QinQ in the guests). `uninstall.sh --yes
--remove-install-dir` with a live tunnel up left no device, bridge, rule, chain, listener or libvirt network. The one-liner on that
box then installed 2.16.0 in 57 s, and the smoke test passed again.

Observed, not fixed (not this feature): a managed `bridge` network's interface doesn't survive a reboot, because it is made with `ip
link add` and nothing rebuilds it. A VM on one now says its network isn't running instead of "Cannot get interface MTU". Fixed in 2.16.3.

### 2026-10-21 — v2.15.0 (bp8, bare metal, owner's test server)

A clean Ubuntu 24.04 install (kernel 6.8.0-147) with the real one-liner: 2.5 minutes, no errors. The BIOS had both
VT-x and VT-d switched off; they were switched on from the OS with Intel's Server Configuration Utility (syscfg 16.0.13,
checksum verified against Intel's page; `syscfg /bcs "" "Intel(R) Virtualization Technology" 1` and the same for
"Intel(R) VT for Directed I/O"), then a reboot. Ubuntu's kernel has `CONFIG_INTEL_IOMMU_DEFAULT_ON=y`, so no kernel
flag was needed. Section 18 passed in full. Found and fixed on the way (all in the 2.15.0 notes):

- 2.14.0 listed 27 devices, among them the root NVMe, the management NIC and two USB root hubs; and a VM's own devices
  appeared under "In use by other VMs" with no Detach (ID compared with name).
- A running VM with a PCI device could not be snapshotted (VFIO migration).
- Any template-based VM with a disk-only snapshot could not start again (AppArmor and the cached chain).
- BIOS + L4 crashed the guest at once; clones copied hostdevs; USB showed twice while running.
- The installer let debconf fall through three frontends; needrestart could prompt on a terminal.

Observed, not fixed (outside VirtPilot): in 3 of the 6 restarts that followed snapshot activity on the running GPU VM
(a snapshot then a forced power-off, or a revert), the guest's NVIDIA 595 driver hung at load on the next boot (its
console stops at "NVRM: loading NVIDIA UNIX Open Kernel Module", or udev never creates /dev/disk/by-label/BOOT and the
guest drops to emergency mode). A Hard reset recovered it every time. A snapshot then a clean shutdown, and plain forced
power-offs (6 of 6), never showed it. No Xid errors in the guest after a snapshot, nothing in the host's log.

The test run's own trap: the service user's home is the install directory, so an `rsync --delete` into it removed
`~/.ssh` (the key VirtPilot injects into VMs). The backend makes a new one, but older VMs keep the old key. Protect
top-level dotfiles when syncing a working tree into an install.

### 2026-08-04 — v2.8.2 (adm241) — the upgrade stream cut-off

Reported from another host: the dashboard upgrade truncated its output right after `npm ci`, and a
retry sat on "Backend restarted. Waiting for new version…" indefinitely.

**Root cause, measured not guessed.** The endpoint polled the transient unit with
`systemctl is-active` and treated a non-zero exit as "finished". Verified on the host: a running
`Type=oneshot` unit reports `ActiveState=activating` and `is-active` **exits 3**, while
`ExecMainStatus` is still 0. So the first poll — two seconds in — declared the upgrade complete,
emitted `done: 0`, and killed the journal tail mid-build. The dashboard then began waiting for a new
version before the build had started, and gave up 90s later.

Both reported symptoms were this single bug. The upgrade itself ran correctly throughout.

**Reproduced and fixed, back to back on the same host.**

| | stream duration | what it showed |
|---|---|---|
| v2.8.1 (bug) | **3 s**, then `done: 0` | cut off as the build began |
| v2.8.2 (fix) | **28 s** | npm ci, both builds, vite transform, chunks — ending only at the genuine restart |

Afterwards: 2.8.2 running, all services active, VMs untouched, no errors.

The same faulty probe also guarded "is an upgrade already running", so a retry could try to start a
unit that already existed. Covered now by a unit test on the state classification.

### 2026-08-03 — v2.8.0 (adm241) — verification, alerting, metrics retention, CI

Deployed onto the same host, upgraded in place from 2.7.1.

**Verified**

- Migration 5 applied on boot; `vm_metrics_hourly` and `system_metrics_hourly` present,
  `user_version` = 5.
- **Metrics rollup, both directions.** Ran the sampler's own rollup SQL and got three hourly rows
  with correct averages; `7d` and `30d` then returned exactly those points, per-VM as well as
  host-wide. An unrecognised range falls back to `1h` rather than erroring.
- **Backup verification on a real chain**: walked a two-link chain (full + incremental), checked
  both images, reported ok, and persisted the result into the backup listing.
- **Verification failure, proved by breaking a real backup.** Overwrote 8 KB in the middle of a full
  backup's qcow2; verify returned `ok: false` carrying qemu-img's actual complaint
  ("refcount table entry 5331 has reserved bits set"), and the alerts endpoint raised a
  `verify-failed` error against that VM. Restoring the good image cleared both.
- **Scheduled-failure alerting, end to end.** Gave a non-existent VM an hourly schedule due five
  minutes ago and let the real scheduler tick: it attempted the backup, failed, wrote
  `lastRunStatus: error` with the underlying message onto the schedule, and the alert surfaced it.
  Deleting the schedule cleared it.
- **Chain-broken alerting**: moving a full backup out from under its incremental raised the alert;
  putting it back cleared it.
- 157 unit tests, `shellcheck` at default severity, and the version-consistency check all pass
  locally and are wired into CI.

**Found by the new tests, fixed before release**

- `deriveDomainXml` carried the source's cached `<backingStore>` into a clone or restored VM. The
  copy's disks are standalone, so the new VM described a chain its files did not have — the same
  stale-cache condition that makes qemu refuse to open a disk outright.
- Firewall validation reported a bad value without saying which rule it came from.

**The update.sh hand-off, tested for real (v2.8.0 → v2.8.1)**

The host was put cleanly on 2.8.0 — so the `update.sh` on disk had the hand-off but not yet the
`-f` fix, exactly what a real 2.8.0 install looks like — and 2.8.1 was published. The dashboard
upgrade then produced:

```
[✓] Updated ad4e805 → bde4acb
[→] Handing off to the updated update.sh…
[→] Building VirtPilot...
[✓] Build complete
[✓] VirtPilot restarted successfully
```

The hand-off fired exactly once (no loop), the second pass rebuilt rather than taking the
"already up to date" exit, and git, `package.json`, `dist/.version`, the API and the built bundle
all landed on 2.8.1 together. Running VMs were untouched.

**A bug this test found — fixed in 2.8.1**

Staging it surfaced something real. `update.sh` switched the working tree onto `origin/main`
*before* hard-resetting, and that switch refuses whenever a tracked file has local modifications —
which is precisely the drift the reset exists to clear, and `npm install` rewriting
`package-lock.json` is enough to cause it. Worse, the failure was silent: output went to
`/dev/null` and `set -e` exited without a word, so the dashboard's update simply stopped after
"Pulling latest changes…". The checkout is now forced and a genuine failure reports itself.

**Not exercised**

- The `schedule-overdue` alert: it only fires when the scheduler *isn't* running, which cannot be
  staged without stopping the service mid-test.

### 2026-08-03 — v2.7.0 (adm241 / 62.238.37.117, clean Ubuntu 24.04) — IN PROGRESS

Full-product pass on a **fresh install**: real `bootstrap.sh` one-liner, then 2.7.0 overlaid.
Host has **no nested virtualisation** (`kvm_amd` won't load), so guests run under TCG software
emulation — everything works, boots are just slow. Single /32 IP and no pre-existing bridge, so
only the managed NAT network is exercised; bridged/existing-bridge networking is untested here.

**Bugs found and fixed**

- **(fixed) `install.sh` executed its own comments as root.** The systemd-unit heredoc is unquoted
  (it has to expand `${INSTALL_DIR}`), and two comment lines contained backticks. Every install ran
  `unable to change to root gid`, `apt upgrade` and `sudo systemd-run` as root, printed three
  confusing errors, and wrote a unit file with the comments blanked out. Backticks removed and a
  warning left in place. `apt upgrade` aborted at its prompt, so no package was actually touched.
- **(fixed) Backing up a VM with an active snapshot recorded the overlay's filename.** The backup
  image was named `<vm>-vda-snap1.qcow2` instead of `disk.qcow2`, so restoring it later wrote a
  stray file beside the real disk and the VM carried on booting the untouched original — a restore
  that reported success and changed nothing. Backups now resolve the VM's own disk by walking the
  backing chain to the first link VirtPilot tracks in `vm_disk_locations` (which stops one link
  short of the shared template). Restore additionally refuses when the VM is booting from an
  overlay, rather than writing a file nothing will read.
- **(fixed) A backup permanently disabled snapshots for that VM.** 2.7.0 created a checkpoint on
  *every* backup of a running VM. A checkpoint pins a dirty bitmap inside the qcow2, and libvirt
  then refuses **all** block operations — `snapshot-create`, `blockcommit`, revert — with
  "cannot perform block operations while checkpoint exists". Checkpoints are now only created when
  incrementals are actually opted into (`kind: incremental`/`auto`, i.e. the Incremental button or
  an incremental-mode schedule). A plain full backup leaves no checkpoint and snapshots keep
  working. Snapshot creation also now fails with an explanatory message instead of raw virsh output.
- **(fixed) Restoring over a VM that had checkpoints left it unbootable.** Replacing the image
  invalidates the bitmaps libvirt still believes in; the checkpoint then cannot be deleted and qemu
  refuses to open the disk ("Failed to get write lock"). Restore now clears the VM's checkpoints
  *before* touching the images, while libvirt can still remove them cleanly.
- **(fixed) Malformed request bodies returned 500.** A multipart upload posted with a JSON
  content-type — or any truncated body — reached the global error handler as an "Unhandled error"
  stack and a 500. body-parser failures are now 400 (413 for oversize).
- **(fixed) Un-ticking a storage directory's "default" checkbox silently did nothing.** The server
  only ever moves a default, never clears one (correct — every purpose must always have exactly one),
  but the dialog let you untick it and reported success. The checkbox is now disabled with an
  explanation once the directory holds the flag.

**Verified on the clean install**

- `bootstrap.sh` → `install.sh` end to end: apt deps, Node 20, libvirtd, storage tree, nginx on
  :3001 with a self-signed cert, backend on 127.0.0.1:3002, sudoers, systemd unit, default NAT
  network `myNet` (10.0.1.0/24, bridge `vp0`). Re-running `install.sh` preserved the password hash
  and `JWT_SECRET`.
- Auth: unauthenticated API 401, wrong password 401.
- Storage dirs: seeded default, add, all eight invalid paths rejected with accurate messages,
  `$`-in-path accepted, default shifting, delete.
- Templates/ISOs: URL download, multipart upload, rename (meta.json), move between dirs.
  **SSRF guard rejected all six vectors** — link-local, loopback, IPv4-mapped IPv6, RFC1918,
  `file://`, and `localhost`.
- VM lifecycle under TCG: create from template (UEFI + NVRAM), start, cloud-init applied hostname
  and SSH key, DHCP lease from the managed NAT network, **guest reached the internet through NAT**,
  add second disk, resize vda 2→3 GB, `vm_disk_locations` rows correct.
- Port forward: created with a DHCP reservation, DNAT rule correctly scoped to `-i eth0`, matching
  FORWARD ACCEPT rule.
- Backups on a clean install: full 198 MB, **incremental 403 KB**, chain metadata correct,
  checkpoints created, `crash-consistent` correctly reported (Alpine has no guest agent).
- Restore over the VM, restore-into-a-new-VM, and clone all succeeded.

**Bugs found and fixed (continued)**

- **(fixed) A restore left the VM unbootable via a stale backing chain.** libvirt caches each disk's
  chain in `<backingStore>` inside the persistent XML. Replacing an image out-of-band leaves that
  cache describing a chain the file no longer has — on the test VM, *vda*'s cached backing pointed
  at *vdb*'s image, so qemu opened that file twice and refused to start the domain with
  `Failed to get "write" lock`. Restore now strips the cached chain and re-defines, so libvirt
  re-probes from the images.
- **(fixed) A deny-all firewall locked the operator out of their own firewall.** Applying rules
  resolved the VM's IP from its static allocation or the host ARP cache. A VM on a managed NAT
  network has no static allocation, and a deny-all inbound policy is precisely what stops ARP
  resolving — so the next apply, including the one undoing the policy, failed with "Could not
  resolve VM IP". Resolution now also consults libvirt's DHCP leases, which are unaffected by guest
  reachability. Verified by flushing the host ARP cache under a deny-all policy: apply still succeeds.
- **(fixed) Status codes.** Snapshot creation blocked by checkpoints returned 500 (now 409);
  deleting a template or ISO that does not exist returned 500 (now 404).

**Verified (continued)**

- **Full clean-slate regression on a fresh VM**, end to end: full backup leaves no checkpoint →
  snapshot create and delete both work → requesting an incremental opts in to a checkpoint and takes
  a full with an explanatory note → the next run is a true incremental (861 KB) → snapshot is now
  refused with the explanatory message → restore clears the checkpoints, refreshes the backing chain
  and the VM **boots** → and the guest proves the rollback: the marker written before the backup is
  present, the one written after it is gone.
- Section 6: a VM created on a non-default storage dir puts its disk on that mount while NVRAM,
  `name.txt` and the cloud-init seed stay on the system root — and it boots from the non-default mount.
- Section 7: moving a VM disk is refused while the VM runs (409), and the three-phase move relocates
  the file, rewrites the domain XML, updates `vm_disk_locations`, cleans up the source folder, and
  the VM starts from its new home.
- Section 8: missing-file detection flags `fileMissing`, start fails with a clear libvirt error, and
  the flag clears when the file returns.
- Firewall chains are created and torn down correctly; NIC bandwidth shaping applies and produces an
  htb qdisc.
- Section 12 negative tests: duplicate VM name 409, invalid name 400, no networks 400, malformed
  UUID 400, deleting a storage dir still holding disks 400 (with the disk count), traversal in a
  backup id 404.
- Activity log recorded 61 entries across 18 event types; the metrics DB held 18 per-VM and 122
  host samples; 9 host devices enumerated; APT reported 71 upgradable packages.
- **2FA, full lifecycle**: enrolment returns a secret and a QR data URL; enabling makes login return
  `requiresTotp` with a `tempToken` and no session token; a wrong code is refused; a correct code
  issues a working session token; **replaying that code is refused**; a forged `tempToken` is
  refused; and a *session* token cannot be passed off as a `tempToken` (the `pending2fa` claim is
  checked). Disabling restores password-only login.
- **WebSocket upgrade auth** on `/ws/console`, `/ws/ssh` and `/ws/vnc`: 101 with the token in
  `Sec-WebSocket-Protocol`, **401 with no token, and 401 for a token in the query string** — the 2.6
  hardening holds on all three endpoints.

**Bugs found and fixed (continued)**

- **(fixed) Port forwarding never worked on a managed NAT network.** The DNAT rule was correct and
  counted hits, but the companion `FORWARD ... -j ACCEPT` was **appended**, landing below libvirt's
  own jumps — and the chain they lead to ends with
  `-o <bridge> -j REJECT --reject-with icmp-port-unreachable`. The packet was rejected before our
  ACCEPT was ever consulted, so an external client got "connection refused" while the DNAT counter
  ticked up. The rule is now **inserted** at the head of FORWARD. Verified from an external client:
  before the fix, connection refused; after, the connection reaches the guest's sshd.
- **(fixed) A snapshot taken while the VM was stopped could never be deleted.** libvirt only applies
  dynamic ownership when there is a qemu process to label for, so an overlay created for a shut-off
  domain keeps `root:root 0600` — which the service account cannot chmod. Deleting the snapshot then
  runs `qemu-img commit` as `libvirt-qemu` and fails with "Permission denied", leaving an
  undeletable snapshot and a VM permanently running off the overlay. Overlays are now pre-created by
  the service at 0660 and handed to libvirt with `--reuse-external` (the same approach as the backup
  targets), and a failed snapshot cleans up the files it made.
- **(fixed) Invalid firewall rules were accepted at save time.** A rule with an out-of-range port
  saved with 200 and only failed later at apply, after the operator had left the page believing it
  was in force. Rule sets are now validated on save and rejected with a 400 naming the offending
  rule.

**Verified (continued)**

- **Port forward end to end from an external client**, after deleting and recreating the forward
  through the API so the fix was genuinely exercised.
- **Offline snapshot create + delete**: the overlay is `virtpilot:virtpilot 0660`, the delete commits
  it away, the domain returns to its base disk, the overlay file is removed and the VM starts.
- VM operations: autostart on/off, boot-order read and write, CD-ROM attach and detach, CPU/RAM edit
  (correctly refused while running, applied when stopped), and rename — which updates the domain,
  `name.txt` and the metadata record, and renames back cleanly.
- Firewall validation: out-of-range port, reversed range, ports on ICMP, bad direction, bad action,
  malformed source CIDR and an invalid default policy are all rejected with 400 and a specific
  message; a valid rule set saves, applies and installs its chains.
- Activity log clearing (84 entries → 0); `maxLogs` clamps to its 10–10,000 bounds.
- The IP allowlist round-trips, and **refuses an allowlist that would exclude the caller's own IP**
  rather than locking the operator out.

- **(fixed) The firewall and port forwarding fought over FORWARD, and the winner depended on the
  order you configured them in.** Both insert at the head of the chain, so configuring the firewall
  first left a later port forward sitting *above* it — quietly punching a hole through a deny-all
  inbound policy — while configuring the forward first let the firewall shadow it. Measured both
  ways: identical settings, opposite security outcomes. The per-VM firewall is the policy and a port
  forward is only address translation, so the firewall now always wins: adding a forward re-asserts
  the VM's firewall jumps at the head. Verified that both orders now produce identical rule ordering,
  that a deny-all policy blocks a forwarded port, and that adding an explicit allow rule for the
  forwarded port makes it reachable from an external client again.

**Verified (final)**

- **All three WebSocket endpoints driven for real**, not just handshaked: `/ws/console` returned the
  guest's serial login prompt through `virsh console`, `/ws/ssh` gave an interactive shell where
  `hostname; id` ran inside the guest, and `/ws/vnc` returned qemu's `RFB 003.008` banner.
- All nine starter template-set URLs return 200 — no repeat of the dead-mirror problem that shipped
  in an earlier release.
- Host devices enumerate (7 PCI, 2 USB).

**Final end-to-end regression on a fresh VM**, run after all thirteen fixes were in place: create from
template → boot under TCG with cloud-init → snapshot create and delete → full backup (named
`disk.qcow2`, no checkpoint left behind) → incremental chain → clone → restore-into-a-new-VM →
restore over the original. The rollback was proved with a marker file: written *before* the backup,
changed *after* it, and back to its original contents once the VM restarted. `<backingStore>` count
after the restore: 0.

**Measured, not assumed**: `GET /api/vms` with two running guests returns in **0.55 s** — an earlier
suspicion that its per-VM `virsh` fan-out was a bottleneck did not survive measurement. A transient
`000` from nginx during a heavy multi-guest phase did not recur across repeated probes and left
nothing in either nginx's or the service's log.

**Section 13 — self-upgrade (run after v2.7.0 and v2.7.1 were published)**

Both upgrades were driven through `GET /api/system/upgrade`, the SSE endpoint the dashboard's
**Update** button calls, with the JWT in the `Authorization` header.

- **2.6.1 → 2.7.0**, the path a real existing install takes. The clone was reset to `v2.6.1` and
  rebuilt first so the upgrade ran the *previous* version's `update.sh` — which is what actually
  happens, and the reason a migration can never cover its own release. It recovered from the
  detached HEAD `bootstrap.sh` leaves behind ("switching back to main"), pulled a6b0ff0 → 9cf6483,
  verified apt packages, ran `npm ci`, rebuilt both packages and restarted the service. Version,
  `dist/.version` and the sidebar string in the built bundle all moved to 2.7.0 together, and the
  update card went to `updateAvailable: false`.
- **2.7.0 → 2.7.1** likewise.
- **Running VMs were untouched**: the qemu process kept its original start time straight through,
  and the guest's serial console still answered afterwards. The service restarts, the guests do not.
- **Operator state survived**: login worked immediately (JWT secret and password hash preserved),
  and VMs, networks, templates, storage directories and backups were all intact. The upgrade is
  recorded in the activity log as `system.virtpilot.upgrade`.
- The SSE stream ended early. At the time this was put down to the service restart closing it;
  that was wrong, and the real cause was found later — see the 2.8.2 entry.

**One fragility found while rolling the host between versions (fixed in 2.7.1)**

Rolling back with `git reset --hard` leaves untracked files behind, so a `git clean -fd` is the
natural follow-up — and that deleted `/usr/local/virtpilot/.ssh/`, the keypair VirtPilot injects
into every VM it builds. The backend silently generates a new one, so new VMs keep working while
every VM created earlier keeps the old key in its `authorized_keys` and can never be reached from
the SSH tab again; only the serial console gets you back in. Nothing VirtPilot ships runs
`git clean` (`update.sh` uses `git reset --hard`), so no install can have hit this unaided — but
the keypair is now git-ignored, which is enough for `git clean -fd` to spare it. Verified: after
the fix `git clean -nd` no longer lists it, and the key survived the 2.7.1 upgrade unchanged.

**Not testable on this host (environmental, not defects)**

- **Host-device passthrough** — the box is itself a VM with no IOMMU groups, so VFIO cannot bind.
- **Bridged and existing-bridge networking** — a single /32 public IP and no second NIC. Only the
  managed NAT network was exercised.
- **Nested guests run under TCG**, so nothing here says anything about KVM-accelerated performance.
(Section 13, the self-upgrade, was blocked at first for want of a published release and is
covered above now that v2.7.0 and v2.7.1 exist.)
- Saving a firewall rule with an out-of-range port (`portRange: "99999"`) is accepted with 200;
  validation only happens at apply time, so an invalid rule can be persisted and fail later.
- Snapshot deletion against a *stopped* VM failed once with a truncated `qemu-img commit` error;
  the running-VM path (blockcommit) works.
- Section 13 (in-dashboard self-upgrade) needs a published release newer than the installed build.

### 2026-08-03 — v2.7.0 (slc-gateway, isolated instance)

Sections 14–17 run against a throwaway Debian 13 guest (UEFI, static IP, guest
agent installed) on a second VirtPilot instance with its own `STORAGE_ROOT` and
port. The production install on the same host was untouched throughout.

**Method note.** Do not point a second backend at a shared host without first
checking `port-forwards.json`. `portForwardService.applyAllRules()` strips
*every* `virtpilot-`-tagged nat PREROUTING rule at boot and re-adds only those in
its own storage root — a second instance would silently delete the first's port
forwards. This host had none, so the QA instance was safe.

**Bugs found and fixed in this release**

- **(fixed) libvirt push-mode backups produced images nothing could read back.**
  A target file libvirt creates itself has no previous owner to remember, so the
  security manager labels it `root:root 0600` when the job releases it. The
  backup reported success, then every later `qemu-img` call — the rebase that
  chains an incremental, the convert that flattens a chain on restore — failed
  with "Permission denied". Both incremental backups *and* restores of any
  push-mode backup were broken. Targets are now pre-created by the service at
  mode 0660 and handed to `backup-begin --reuse-external`, which also lets the
  incremental's backing pointer be set at creation rather than patched in after.
- **(fixed) A restore refused for a legible reason returned HTTP 500.** Broken
  chain, VM still running, name already taken and corrupt backup all reported as
  server faults. They are 4xx now (409/422/400), which is what the dashboard
  needs to tell the operator what to do.
- **(fixed) `virsh undefine` was not asked to drop checkpoint metadata.** Deleting
  a VM that had been backed up incrementally worked in the default path only
  because removing its storage takes the checkpoints with it; a "keep the
  storage" delete could be refused. `--checkpoints-metadata` is now passed, with
  a fallback for libvirt older than 5.6.

**Verified**

- Freeze window: **0.074 s** maximum guest stall across an 8 s backup that copied
  1.4 GB, measured with a 10 Hz clock loop inside the guest doing continuous
  writes. Pre-2.7 this gap was the whole copy duration. Regression guard for 15.1.
- Incremental really is a delta: 4.1 MB against a 1.4 GB full, with
  `backing file: ../<parent-id>/disk.qcow2` — relative, so the tree is relocatable.
- **Chain integrity, end to end.** A 3-link chain (full → inc → inc) restored into
  a new VM produced a guest containing all three generation markers *and* exact
  md5 matches for a 200 MB and a 30 MB random payload written at different points
  in the chain. The restored disk is standalone.
- Restore-as-new after the source VM was **deleted outright** rebuilt a working
  machine, new UUID/MAC/NVRAM/VNC port, fresh IP (10.0.0.3 while the source kept
  10.0.0.2), warning returned naming both.
- Clone of a running VM: `app-consistent`, standalone disk, zero references to
  the source UUID in the clone's XML, source's checkpoint list unchanged, second
  concurrent clone refused with 409. Clone keeps a shared ISO on `sdb` and gets
  its own cloud-init seed.
- Fallbacks all take a full backup and say why rather than failing: no parent yet,
  VM stopped (`offline-convert`), guest agent stopped (`crash-consistent`).
- Chain safety: deleting a parent → 409 with `requiresCascade` and the dependents
  listed; `?cascade=true` removes the subtree; retention kept an expired full that
  still had a live incremental on it; a hand-deleted full marked its descendants
  `chainBroken` and their restore was refused rather than producing a corrupt disk;
  a stale checkpoint whose backup directory was removed was swept on the next run.
- Compression: 636 MB vs 1.4 GB uncompressed, still via `libvirt-backup`.
- Overwrite restore rolled the guest back correctly — a file written after the
  backup was gone, files inside it present.
- Name collisions on both clone and restore-as-new left no orphaned disks.
- Zero stack traces in the service journal across the entire run.

**Not covered**

- Multi-disk VMs (extra `vdb`) through the incremental path — single-disk only.
- Backups to a `BACKUP_ROOT` on a separate filesystem or NFS mount.
- A host where `domcapabilities` reports `<backup supported='no'/>`, so the
  `snapshot-convert` tier (2) was never exercised on real hardware; only its
  building blocks (external snapshot + blockcommit) are shared with the existing
  snapshot code, which this host does exercise.
- Schedules firing on their own timer — the scheduler path was tested by calling
  `createBackup` with the same options the scheduler passes, not by waiting.

### 2026-05-05 — v2.3.0 (62.238.0.136, clean install)

Full pass with the following findings. Bugs marked **(fixed)** were patched into v2.3.1 in the same commit as this entry.

**Bugs**
- **(fixed) `getVmDisks` couldn't populate `storageDirId`/`storageDirName` when called with a UUID.** [vmService.ts](packages/backend/src/services/vmService.ts:181) called `virsh domuuid <name>` to resolve UUID → location lookup, but every public API path passes the UUID directly, not the libvirt name. `virsh domuuid` errors on UUIDs ("failed to get domain"), the catch swallowed it, and the disk-locations map ended up empty. Visible consequence: the Move button on the VmDetail Disks tab never appeared (its render-gate is `d.storageDirId`). Fix: detect a UUID-shaped input and skip the virsh round-trip. Verified after hot-patch — vda/vdb now show their storage dir name in `/api/vms/:uuid` response.
- **(fixed) Move-to-wrong-purpose returned HTTP 500.** Templates `/move` and ISOs `/move` routes had a single catch-all that funnelled every error to 500. ValidationError → 4xx now, matching the `/api/storage/dirs` route's pattern.

**Footguns / docs gaps**
- `/tmp` and `/var/tmp` aren't rejected by `assertPathSafe`. Registering one works; `/tmp` survives until next boot, then disappears. Consider adding to FORBIDDEN_PARENTS or a follow-up "well-known ephemeral location" warning at create time.
- A relative path like `relative/path` is rejected with "cannot be inside the VirtPilot install directory" instead of "must be absolute". `path.resolve` runs the input through `process.cwd()` (the install dir) before `assertPathSafe` sees it, so the normalised path lands inside the install dir. Functionally correct but the error message hides the real reason. Worth a one-line tightening.
- Path-traversal via `..` is *technically* rejected — `path.resolve` normalises before the safety check, so `..` always resolves to a real path that may or may not exist. The explicit `if (norm.includes('..'))` check is dead code. Not a vuln but the comment lies.

**Out of scope for this run**
- Cross-filesystem move (7.8) — needs a second physical mount or a tmpfs-backed bind mount; deferred until the test environment offers one.
- Self-upgrade (Section 13) — only meaningful when there's a newer release tag.
- Port-forward exercise — happy-path NAT verified; full forward-rule walk left for the next run.

**Changelog notes**
- The default storage dir's `templates/` and `isos/` subdirs are mode 0755 (inherited from `install.sh`'s `mkdir -p`); other dirs registered later get 0770 (set by `ensurePurposeSubdirs`). Both work — libvirt-qemu only needs read for templates/isos. Inconsistency is benign but worth a sentence in the docs.
