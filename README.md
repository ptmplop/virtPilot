<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/frontend/public/brand/virtpilot-horizontal-dark.svg">
    <img src="packages/frontend/public/brand/virtpilot-horizontal.svg" alt="VirtPilot" width="360">
  </picture>
</p>

A lightweight, web-based KVM/QEMU management UI that installs on top of a minimal Ubuntu setup, making it easy to create, run and test virtual machines without wrestling with command-line tools. Manage VMs, networks, snapshots, backups and ISOs directly from your browser, powered by libvirt and virsh on the host.

VirtPilot does not run a control plane, an agent, or a database of truth. VM state is read live from libvirt; templates and ISOs sit on disk. What libvirt does not track itself, such as metrics history, storage directories, port forwards and backup schedules, is kept in a small SQLite file and a few JSON files on the host.

---

## Features

- **VMs** - create from cloud images with cloud-init, BIOS or UEFI (OVMF + swtpm), a console window with tabs and split panes (serial console, SSH and the VNC display, on the same VM or any other) over WebSockets; clone any VM into an independent copy without shutting it down
- **Templates & ISOs** - upload them or fetch them by URL; each VM from a template is a thin qcow2 overlay on it; turn a snapshot, of a running VM too, back into a template
- **Storage** - keep templates, ISOs, VM disks and backups on any folder the host has mounted: a second disk, an iSCSI or Fibre Channel volume, NFS. VirtPilot notices when one goes away and says so, and never writes into the empty folder under it. See [SAN and NAS storage](#san-and-nas-storage)
- **Networking** - bridged interfaces, on a bridge of your own or one VirtPilot manages with a dedicated NIC (see [Managed bridges](#managed-bridges)), and managed NAT bridges (`vp0`, `vp1`, …); private VXLAN networks between VMs, on this host or across several, that guests can tag their own VLANs on (see [VXLAN networks](#vxlan-networks)); per-NIC bandwidth shaping via Linux `tc`; a per-VM firewall on every kind of NIC that stays in force by itself, through restarts of the VM and the host and changes of address (see [VM firewall](#vm-firewall))
- **Snapshots** - of a running or stopped VM: of its disks with UEFI firmware, and of its memory too on a running BIOS VM. Each shows what it costs on disk
- **Device passthrough** - give a VM a GPU, a network card, a disk controller or a USB device directly. The Devices page lists only what this host can give away, keeps each IOMMU group together, can keep a card for VMs from boot and split an SR-IOV network card into virtual functions, and says exactly what to change when the host isn't ready. See [Device passthrough](#device-passthrough)
- **Backups** - full and incremental (libvirt checkpoints + qemu dirty bitmaps), scheduled or on demand, on the host or on a NAS (`BACKUP_ROOT`). Restore over the original VM, or rebuild the whole machine as a new one. See [Backups](#backups)
- **Metrics** - CPU, memory, disk and network, for the host and for each VM: live, and the last hour, day, 7 days and 30 days
- **Auth** - one password, with optional two-factor codes (TOTP) and an IP allowlist. A session lasts 24 hours, and its token is kept in the browser's local storage
- **Upgrades** - the dashboard upgrades VirtPilot from its GitHub releases, and the host's own packages, in systemd units of their own that go on if the browser or VirtPilot itself goes away, with the output live in a window

---

## Install

### One-liner (recommended)

On a fresh Ubuntu 24 host, as root:

```bash
curl -fsSL https://raw.githubusercontent.com/ptmplop/virtPilot/main/bootstrap.sh | sudo bash
```

`bootstrap.sh`:

1. Installs `git` if missing
2. Clones (or pulls) the repo into `/usr/local/virtpilot`
3. Hands off to `install.sh`

`install.sh`:

1. Installs APT dependencies - `qemu-kvm`, `libvirt-daemon-system`, `libvirt-clients`, `virtinst`, `ovmf`, `swtpm`, `swtpm-tools`, `genisoimage`, `bridge-utils`, `iptables`, `nftables`, `conntrack`, `curl`, `openssl`, `build-essential`, `pciutils`, `python3`, `nginx`
2. Installs Node.js 24 from NodeSource, in place of an older one (skipped if 22 or newer is there already)
3. Makes the system user `virtpilot`, which the service runs as, and starts `libvirtd`
4. `npm ci` and `npm run build` for both packages
5. Creates `/var/lib/virtpilot/{templates,isos,vms,cloud-init,backups}` and a self-signed TLS certificate
6. Prompts for a web-UI password (8+ chars) and writes `packages/backend/.env` with fresh secrets
7. Puts nginx in front, on port 3001 with TLS. Sites it serves already stay as they are
8. Installs and starts the `virtpilot.service` systemd unit, and makes a first NAT network, `myNet`, on a range the host doesn't use

When it finishes you get:

```
Web UI:      https://<host-ip>:3001
Password:    the one you just set
```

The certificate is self-signed, so the browser warns on the first visit. To use your own, replace `/var/lib/virtpilot/tls/cert.pem` and `key.pem` and run `sudo systemctl reload nginx`.

### Manual install

If you'd rather see what's happening:

```bash
sudo git clone https://github.com/ptmplop/virtPilot.git /usr/local/virtpilot
cd /usr/local/virtpilot
sudo bash install.sh
```

`install.sh` insists on being run from inside a git clone - upgrades fetch the new version with git, so a tarball install would break them.

---

## Updating

On the Dashboard, press **Update now** when Updates shows a new version. The window shows the output as it comes, and the page reloads once the new version is up. Running VMs carry on. With two-factor authentication on, it asks for a code first.

From the shell:

```bash
cd /usr/local/virtpilot
sudo bash update.sh         # no-op if already at HEAD
sudo bash update.sh --force # rebuild even when up to date
```

An upgrade that fails, for want of a connection say, leaves the version before it running. Start it again, either way: it does all of it. If the dashboard says that the upgrade to the version you have isn't finished, press **Finish upgrade**.

An upgrade also moves a host that still has Node.js 20, which gets no security fixes any more, to 24. If it can't be fetched, VirtPilot goes on with 20.

**The host's own packages** are listed under it, with what apt would change and **Upgrade all**. It installs new kernels too, and says when the host needs a restart to use one. After an upgrade that was cut short, by a power cut say, it finishes that first.

---

## Locked out?

**The password is forgotten, or somebody else knows it.** Set another one. Nothing else changes, VMs keep running, and everybody who is signed in with the old one is signed out:

```bash
cd /usr/local/virtpilot
sudo VP_RESET_PASSWORD=1 bash install.sh
```

**The authenticator is lost, or the IP allowlist leaves you out.** This turns off both, at once:

```bash
sudo node -e 'const fs = require("fs"), f = "/var/lib/virtpilot/user-settings.json", s = JSON.parse(fs.readFileSync(f)); s.totpEnabled = false; s.ipWhitelist = []; fs.writeFileSync(f, JSON.stringify(s, null, 2))'
```

---

## Uninstalling

```bash
sudo bash /usr/local/virtpilot/uninstall.sh
```

It lists what goes and what stays, and then asks.

- **Goes:** every VM made with VirtPilot, running or not, its networks, firewall rules and port forwards, the service with its user, and `/var/lib/virtpilot` with the disks, templates, ISOs and backups in it.
- **Stays:** storage directories elsewhere and volumes mounted inside `/var/lib/virtpilot`, with everything on them, and the templates in `/var/lib/virtpilot` that disks there are built on; VMs, networks and rules that aren't VirtPilot's; the packages (`--purge-deps` removes QEMU, libvirt and nginx, unless other VMs or websites use them, but not Node.js and the build tools) and the project folder (`--remove-install-dir`).

Backups on a volume that stays can be used again. After a new install, set `BACKUP_ROOT` to their folder, and each can be restored as a new VM.

---

## SAN and NAS storage

VirtPilot keeps templates, ISOs and VM disks in **storage directories**: folders on the host, added on the Storage page. A folder can be on anything Linux can mount, so a volume on a SAN or a NAS works as soon as the host has it mounted. VirtPilot doesn't log in to a SAN or mount anything itself. That stays with the host.

| Volume | Use it for | Good to know |
|---|---|---|
| iSCSI or Fibre Channel, with ext4 or XFS on it | anything | One host at a time. Mounted on two hosts at once, ext4 and XFS destroy themselves |
| NFS, version 3 or 4 | anything | `root_squash`, `no_root_squash` and `all_squash` all work |
| SMB | templates and ISOs | If the server goes away in the middle of a write, Ubuntu 24.04's SMB client can leave a VM stuck until the host is restarted. For VM disks and backups use NFS or iSCSI |

### Setting one up

1. **Mount it**, in `/etc/fstab` so that it comes back by itself. `_netdev` waits for the network, and `nofail` lets the host start without the volume:

   ```
   /dev/mapper/mpatha             /mnt/san    ext4   _netdev,nofail   0 0
   nas.example.com:/virtpilot     /mnt/nas    nfs    _netdev,nofail   0 0
   //nas.example.com/isos         /mnt/isos   cifs   _netdev,nofail,credentials=/root/.smb-isos,uid=virtpilot,gid=virtpilot,file_mode=0664,dir_mode=0775   0 0
   ```

   With multipath, name the `/dev/mapper` device rather than the file system's UUID, which every single path shows as well.
2. **Let VirtPilot write to it.** The service runs as the user `virtpilot`: `sudo chown virtpilot:virtpilot /mnt/san`. On an NFS export with `root_squash`, do that on the NAS, by the user's number (`id virtpilot`).
3. **Storage → Add directory**, and choose what it is for. It is checked first: that it is mounted, that VirtPilot can write there, and that QEMU can read it.

A VM's definition, UEFI settings and first-boot disc stay on the host. Its backups hold what it takes to make them again.

### When a volume goes away

The Storage page and the pages of the VMs on it say what is wrong: not mounted, not answering, read-only, or shut down after disk errors. VirtPilot refuses what can't work, with the reason, and carries on with everything else. Nothing is ever written into the empty folder under a mount point.

- **VMs set to start with the host** start as soon as their storage is there, even if that is minutes after the host.
- **A running VM waits.** Its writes stop until the storage answers again, and then it goes on. For that, leave NFS on `hard`, its default: with `soft`, guests get disk errors instead.
- **iSCSI and Fibre Channel with multipath** give up after a while, about a minute with common settings. Linux then shuts the file system down, and it stays down when the SAN is back: stop the VMs on it, `umount` it and `mount` it again. For VM disks, put `no_path_retry queue` in `/etc/multipath.conf`, so that VMs wait however long it takes.
- **A full volume** pauses the VMs that write to it. Make room and press **Resume**. Copies that wouldn't fit are refused before they start.

### One share for several hosts

Hosts can have a storage directory on NFS or SMB in common, for one set of templates and ISOs above all. On NFS their VMs can be in it too: each host knows its own and leaves the others' alone.

- **Look on the other hosts before you delete or replace a template or an ISO.** VirtPilot refuses while a VM uses it, but it only sees the VMs of its own host and the disks that are on the share. If only disks of VMs it doesn't know are built on a template, it asks: another host may have a template of its own at the same path.
- **The service's user needs the same number on each host** (`id virtpilot`). Otherwise let the NAS map them all to one user, with `all_squash`.

### Backups on a NAS

Set `BACKUP_ROOT` in `packages/backend/.env` to a folder on the mounted share, for example `BACKUP_ROOT=/mnt/nas/backups/host1`, and restart VirtPilot. Give each host a folder of its own there. Backups made before stay in the old folder: move them over to keep using them. If the NAS stops answering in the middle of a backup, the VM being backed up waits for it, as QEMU can't let go of a copy half way.

---

## Backups

### Full and incremental

A **full** backup copies every allocated block of each disk into
`${BACKUP_ROOT}/<vm-uuid>/<backup-id>/`. An **incremental** copies only what
changed since the previous backup, and is stored as a qcow2 whose backing file
points at its parent (`../<parent-id>/disk.qcow2`). A chain therefore reads as
one complete image - restoring any link flattens the whole chain automatically.

Incrementals need three things:

| Requirement | Why |
|---|---|
| The VM is running | libvirt cannot read a dirty bitmap from a stopped domain |
| `virsh domcapabilities` reports `<backup supported='yes'/>` | needs libvirt ≥ 6.0 and a qemu with `blockdev-backup` - Ubuntu 22.04+ |
| The previous backup recorded a checkpoint | the bitmap lives in the qcow2, and the checkpoint is what names it |

When any of these is missing, the run takes a **full** backup instead and records
why on the backup - a schedule never silently skips.

Schedules choose between *always full* and *incremental with a fresh full every
N backups*. Capping the chain length is deliberate: a long chain is slower to
restore, and every link after a damaged one is lost with it.

### Chain safety

- Deleting a backup that later incrementals build on is **refused**. The dialog
  offers to delete the whole subtree instead.
- Retention obeys the same rule: an expired full backup that still has a live
  incremental on top of it is kept until that incremental expires too.
- A VM's newest good backup is kept whatever its age, so that a VM whose backups
  have begun to fail doesn't end up with none.
- A backup whose ancestors have gone missing is marked **chain broken** and
  cannot be restored - rather than handing back a silently corrupt disk.

### How the copy is taken

Backing up a *running* VM never freezes its filesystems for the length of the
copy. Four mechanisms, best first; each backup records which one ran.

| Method | When | Guest impact |
|---|---|---|
| `libvirt-backup` | the VM is running, which is nearly always how it goes | held still for the milliseconds the job takes to start |
| `snapshot-convert` | running, and libvirt can't back it up | writes to a layer on the side meanwhile, which is merged back afterwards |
| `direct-convert` | running, and neither of those works | none, but the disk is copied while it is written to, so check the file system after a restore |
| `offline-convert` | the VM is off | none |

Only `libvirt-backup` can produce incrementals. With the QEMU guest agent in the VM, the guest writes out its file systems first, so the copy is consistent for its applications too.

### Restoring

- **Roll back** - replaces the source VM's disks. The VM must be stopped, and have no snapshots. The new disks are written beside the old ones and only then take their place, so a restore that fails leaves the VM as it was, and there has to be room for both.
- **New VM** - rebuilds the entire machine from the backup's stored domain
  definition: new UUID, new MAC addresses, a fresh IP where the original held a
  static one, its own NVRAM, and a regenerated cloud-init seed so the guest
  boots under the new name. Works even if the original VM has been deleted.
  A guest that was installed by hand, from an ISO for example, has no seed: it
  keeps its name, login and machine ID, and the result says what to do before
  it runs beside the original.

Both flatten any incremental chain, so the restored VM gets one standalone image.

## Device passthrough

A VM can be given host hardware directly: it sees the real device, and the host stops using it while the VM has it.

**What the host needs.** Hardware virtualisation (Intel VT-x or AMD-V) and the IOMMU (Intel VT-d or AMD-Vi), both switched on in the firmware setup, plus interrupt remapping. Ubuntu 24.04's kernel turns the IOMMU on by itself once the firmware offers it, so no kernel flag is needed. The **Devices** page checks each of these and, when one is off, names the firmware setting or kernel flag to change. USB passthrough needs none of the IOMMU part.

**What is offered.** Only devices a VM can use: GPUs, network cards, storage, USB controllers, accelerators and USB devices. A two-socket server has a couple of hundred PCI functions, nearly all chipset and processor plumbing; those are listed separately with the reason, as are the devices the host needs (the controller holding a mounted disk, the network card carrying the host's address or a bridge VMs use, the card drawing the host's screen).

**IOMMU groups.** VFIO only gives a VM a device when nothing else in its IOMMU group is still used by the host, so a device comes with the rest of its group, and the list says so before you choose it. A group that would take something the host needs is not offered.

**When a change happens.** A graphics card, or a device that shares its group, is added or removed when the VM starts or stops. Other devices (network cards, disk controllers, USB devices) change while the VM runs if the guest takes them, and otherwise at its next start. Starting a VM checks first and says in words what is wrong: a device that has left the host, a group-mate the host still uses, a device another running VM has, a card too large for BIOS firmware, or not enough free memory.

**GPUs.** Use UEFI firmware: BIOS (SeaBIOS) guests can't place a modern GPU's memory window and stop as soon as they start, so VirtPilot refuses that pairing. Install the vendor's driver in the guest as on real hardware. Tested end to end with an NVIDIA L4 and the NVIDIA 595 driver in an Ubuntu 24.04 guest.

**Keep for VMs** binds a device to `vfio-pci` now and at every boot (`virtpilot-passthrough.service`, before libvirt starts any VM), so the host's own driver never touches it. **Virtual functions** splits an SR-IOV network card into cards of its own that can go to different VMs, and the count is restored at boot. Both run through a small root-owned helper, `/usr/local/sbin/virtpilot-passthrough`, which refuses the controller of a mounted disk and the interface with the default route whatever it is asked. Its settings live in `/etc/virtpilot/passthrough.conf`.

**Limits.** A VM with a PCI device passed through keeps all of its memory locked on the host, and can't have its memory saved: its snapshots are disk-only. A clone, or a VM rebuilt from a backup, starts with no passed-through devices. Mediated devices (NVIDIA vGPU) are not managed. **Copy report** on the Devices page puts the host's passthrough facts on the clipboard for a bug report, without addresses or VM names.

## Managed bridges

**New network → Bridge** makes a bridge for you, with a dedicated NIC on it if you choose one, so VMs appear on that NIC's network as if they were physical machines. Nothing on the host OS has to change, and it comes back by itself after a reboot, before any VM that starts at boot needs it.

On the host it is a libvirt network with no forwarding and no address (`virsh net-list`, bridge `vp<N>`). libvirt brings the bridge back at boot; the backend puts the NIC back on it and brings it up as soon as it starts, a few seconds later, and every 30 seconds puts back anything that has gone. A VM started on a bridge that has gone gets it back first.

**It won't cut your host off.** A NIC with an IP address or the host's default route, in IPv4 or IPv6, is never taken, when you create the network or at any time later. A NIC that has picked one up since, that belongs to another bridge or bond, or that has gone from the host, stays off the bridge: the Networks page says why, VMs on the bridge can only reach each other in the meantime, and the NIC goes back on once it is free.

**Leave the NIC out of netplan.** If netplan names it, systemd-networkd takes it off the bridge whenever it reconfigures it, and it can look as if an address is still coming: VirtPilot then holds it off the bridge for two and a half minutes, each boot, in case one is. With none by then it goes on the bridge. A NIC that does get an address stays with the host, even if it loses the address for a while (a cable pulled, a DHCP server down), until it is taken out of netplan.

**On Ubuntu Desktop, and wherever NetworkManager looks after the network,** every NIC with a cable in it gets an address by itself. Free the one for VMs first, with `sudo nmcli device disconnect <nic>`, and then make the bridge. From then on NetworkManager leaves that NIC alone, and VirtPilot's bridges too: VirtPilot tells it to, in `/etc/NetworkManager/conf.d/virtpilot.conf`. Delete the network, and the NIC goes back to NetworkManager; `sudo nmcli device connect <nic>` has the host use it again. After a restart it is VirtPilot that brings that NIC up, so on a host that is itself reached through a VLAN on it, make the bridge in the host's own settings and choose **Existing OS bridge** instead. A Wi-Fi card can't be on a bridge, as Linux mostly doesn't allow it: VMs on a NAT network can use it.

**Upgrading from before 2.16.3.** A bridge already running isn't rebuilt and keeps its VMs, so the upgrade doesn't interrupt them; its libvirt network takes over at the next reboot. If its NIC was down or off it, the NIC goes on and comes up at the upgrade, so those VMs reach that network from then on. A bridge lost to an earlier reboot comes back when the upgraded service starts. An address you added to a bridge by hand doesn't carry over: libvirt's rules for a network with no forwarding block routing through it, so use an OS bridge (**Existing OS bridge**) for that.

## VM firewall

A VM's Firewall tab holds rules for traffic in and out of it. Press **Apply rules** to put them in force, with the VM running or not. From then on VirtPilot keeps them there:

- **At every NIC, whatever the guest does.** The rules are in force at each NIC's tap device, in an nftables table (`nft list table bridge virtpilot`), for traffic across its bridge (a bridged LAN, other VMs on the same network) and traffic routed through this host alike, whatever addresses are in it. For a NIC on a NAT network they are also in iptables (`VP-IN-…`, `VP-OUT-…`), on its addresses and every port forward's, which is what sees a translated forward's real client, and where an allow rule lets in what libvirt would otherwise refuse.
- **Through a restart of the VM or the host.** A hook in libvirt puts them in place as a VM starts, ahead of its first instruction, and the backend puts back the rest when it starts. The hook is root's and runs only `nft` and `iptables-restore`, on rule files the backend keeps ready beside each VM's rules. libvirt finds a new hook when it next starts, so after upgrading it takes effect from your next host restart. Until then the backend covers a VM within seconds of it starting.
- **Through a change of address or NIC.** A new address is covered within about 15 seconds. One comes off only when the network leases it to another VM, another VM has it fixed, or the NIC has gone, and never while a port forward names it. What a guest says for itself, by answering ARP or making up a MAC, doesn't take rules off it or anyone else.
- **Rules applied by a version before 2.17.0** stay exactly as they were, on the one NIC they were for and by address, until you press Apply rules. The tab says so.

What these rules don't touch: the host's own traffic with its guests over IPv4, ARP, DHCP and DHCPv6 (small, at a few frames a second) and IPv6 neighbour discovery, which a guest needs to have a network at all. The host's IPv6 traffic gets no such pass, as Linux would forward a packet claiming one of its IPv6 addresses. Rules can only name IPv4 addresses, but one with no address also holds for IPv6, and so does a default. A frame a guest tags itself can't be looked inside, so only a default or a rule for all traffic applies to it. A macvtap NIC goes around all of this, which the tab says, and a passed-through NIC never touches the host at all. While any VM has rules at its NICs, connection tracking is on across every bridge on the host: it puts fragments back together before the rules see them, and marks each connection with the VM that started it and the VM that let it in, so that only a VM's own count as established. It costs little, counts towards `nf_conntrack_max`, and clashes with anything else on the host that sets connection marks.

## VXLAN networks

A VXLAN is a software-defined private network (SDN) that connects VMs to each other. VMs on one reach each other and nothing else, and it carries no internet traffic, so a VM that needs to get out keeps a NAT or bridge NIC as well. Create one with **New VXLAN** on the Networks page. Nothing has to be installed or configured on the host, and it comes back by itself after a reboot.

**The ID.** Take the next available one (from 100 up), or choose your own from 1 to 16777215. An ID that already exists is refused, whether VirtPilot made it or not: the host's own VXLAN interfaces are checked too.

**Addresses.** One of three:

| Mode | What happens |
|---|---|
| DHCP | This host hands out addresses from the CIDR and takes one itself (the first by default). It offers no gateway and no DNS, so a VM's internet access stays on its other NIC. |
| Static | You pick each VM's address from a pool, and cloud-init sets it. This host has no address on the network, so the dashboard's SSH console can't reach a VM through it. |
| None | VirtPilot stays out of it. VMs set their own, or a DHCP server on the network answers: a VM created from a template asks. If nothing answers, Ubuntu and Debian boot as usual, and other systems can take about a minute longer (Alpine measured at 60 s). |

**VLANs inside a VXLAN.** A VM can tag its own traffic, with nothing to set up on the host. 802.1Q and nested tagging (QinQ, with an 802.1ad or 802.1Q outer tag) pass through the bridge and the tunnel untouched, between VMs on this host and across remote hosts:

```bash
# Inside the VM, where eth1 is its VXLAN NIC
ip link add link eth1 name eth1.10 type vlan id 10              # one tag

ip link add link eth1 name eth1.100 type vlan proto 802.1ad id 100     # two tags
ip link add link eth1.100 name eth1.100.200 type vlan id 200
```

VLAN IDs belong to the VMs: VirtPilot doesn't assign or enforce them, and this host's DHCP server answers untagged traffic only.

**MTU.** 1442 by default: the VXLAN's own 50 bytes and two 4-byte VLAN tags, inside a standard 1500-byte link, so nothing is ever fragmented. On a link smaller than 1500 the default shrinks to fit. VMs using virtio NICs pick it up by themselves and their VLAN interfaces inherit it; other NIC models take it from DHCP or cloud-init.

**Across several hosts.** List the other hosts under **Remote hosts** on its row (or under **Show optional settings** when you make it), on every host (each lists all the others), with the same ID, UDP port and MTU on each. Let only one of them hand out addresses, by choosing None on the others: two DHCP servers on one network hand out clashing addresses.

**Security.** VXLAN does not encrypt or authenticate anything, so between hosts use a private link or a VPN. A VXLAN device that is up listens on UDP on every address of the host and takes frames from anyone, so:

- With no remote hosts its device stays down, and nothing listens at all.
- With remote hosts, firewall rules go in first: chain `VP-VXLAN`, jumped to from the top of `INPUT`, allowing each listed host on that VXLAN only and dropping everyone else on it. Rules match the VXLAN ID, so other VXLAN software on the host is left alone. If they can't be applied, the tunnel stays down and the page says why. They are rewritten every 30 seconds, so something that flushes them or restores an old set is put right.
- If another firewall sits in front of this one (`nft`, or one on the network), it has to pass UDP 4789 between the hosts.

A VM's Firewall tab covers its NIC on a VXLAN as on any other. A frame a guest tags itself can't be looked inside, so only a default or a rule for all traffic applies to it.

On the host each VXLAN is a libvirt network with no forwarding (`virsh net-list`, bridge `vpbr<ID>`) and a kernel VXLAN device on that bridge (`ip -d link show vpx<ID>`). libvirt brings the bridge back at boot; the backend rebuilds the device, its remote hosts and its firewall rules from `networks.json` when it starts, and every 30 seconds puts back anything that has gone, including running VMs' connections if the bridge itself was restarted. No extra packages or privileges are involved: the backend's own `CAP_NET_ADMIN` covers it. A VM attached to it by that libvirt name, with `virsh` or virt-manager, counts like any other.

## Host requirements

- Ubuntu 24.04 (the installer refuses other distributions)
- Root access (the installer needs to install packages, write `/etc/systemd/system`, create `/var/lib/virtpilot`, and raise `fs.aio-max-nr`, as Linux by itself has room for 64 running VMs)
- TCP ports 3001 (the dashboard) and 3002 (the backend, on `127.0.0.1` only) free. The installer looks before it changes anything
- A CPU with hardware virtualisation (VT-x / AMD-V) switched on in the firmware. Without it VMs fall back to software emulation, which is far too slow for real work, and nothing can be passed through; the Devices page says which setting to change
- A pre-existing host bridge if you want to bridge VMs onto the NIC the host itself uses - typically `br0`. Set `DEFAULT_BRIDGE` in `.env` if you use a different name. NAT bridges, and bridges on a spare NIC, are managed by VirtPilot itself and need no setup.

---

## Configuration

`packages/backend/.env` is generated by the installer. The interesting knobs:

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `3002` | The backend's own port, on `127.0.0.1` only. nginx serves the dashboard on 3001 with TLS in front of it |
| `STORAGE_ROOT` | `/var/lib/virtpilot` | Parent directory for everything below |
| `TEMPLATES_DIR` | `${STORAGE_ROOT}/templates` | qcow2 templates |
| `ISOS_DIR` | `${STORAGE_ROOT}/isos` | Uploaded ISOs |
| `VMS_DIR` | `${STORAGE_ROOT}/vms` | VM disks and UEFI settings |
| `CLOUD_INIT_DIR` | `${STORAGE_ROOT}/cloud-init` | First-boot discs, and VMs' firewall rules |
| `BACKUP_ROOT` | `${STORAGE_ROOT}/backups` | Override to keep backups off the system disk. See [Backups on a NAS](#backups-on-a-nas) |
| `DEFAULT_BRIDGE` | `br0` | Host bridge for bridged interfaces |
| `LIBVIRT_URI` | `qemu:///system` | Libvirt connection URI |
| `AUTH_PASSWORD_HASH` | _(prompted)_ | The login password, hashed. To set another one see [Locked out?](#locked-out) |
| `JWT_SECRET` | _(generated)_ | Signs the sessions. A new one signs everybody out |
| `ENCRYPTION_KEY` | _(generated)_ | Encrypts the VM passwords and the two-factor secret VirtPilot keeps, in backups too. Keep a copy of it somewhere else: without it they can't be read |

Restart after editing: `sudo systemctl restart virtpilot`.

Templates, ISOs and VM disks can also go to folders added on the Storage page, which needs no change here.

---

## Useful commands

```bash
systemctl status virtpilot         # is it up?
journalctl -u virtpilot -f         # tail the logs
sudo systemctl restart virtpilot   # apply .env changes
virsh list --all                   # what VMs does libvirt see?
```

---

## Architecture

```
packages/backend/   Express + TypeScript - wraps virsh / libvirt / qemu-img
packages/frontend/  Vite + React 18 + TypeScript + Tailwind CSS
```

- **Live state from libvirt.** `virsh` is the source of truth for VMs, networks, and snapshots. There is no shadow database to fall out of sync.
- **One small SQLite file** at `${STORAGE_ROOT}/virtpilot.db` for state libvirt doesn't track itself: metrics history, storage directories and which disk is on which, and sessions signed out early. See [DATABASE.md](DATABASE.md) for the schema and migration pattern. Networks, port forwards, schedules and settings are JSON files beside it.
- **Console** - `/ws/console?vm=<uuid>` over WebSocket → one shared `virsh console` per VM through `node-pty` (a VM's serial port takes one reader, so every viewer shares it); `/ws/ssh` → `ssh2` into the guest; `/ws/vnc` → QEMU's VNC socket for noVNC.
- **Cloud-init** - `meta-data` and `user-data` written under `cloud-init/<vm>/`, packed into `seed.iso` with `genisoimage`, attached as a virtual CD on first boot. On two drives, SATA and virtio-scsi, as some guests see only one of them in time. The guest's password is in it as a hash.

---

## Development

```bash
git clone https://github.com/ptmplop/virtPilot.git
cd virtPilot
npm install

# backend on :3001
cd packages/backend
cp .env.example .env   # edit storage paths and bridge
npx tsx src/index.ts

# frontend on :5174 (proxies /api and /ws to the backend)
cd packages/frontend
npx vite
```

Node.js 20 or newer is required. Production runs on 24.

See [CLAUDE.md](CLAUDE.md) for project conventions, the version-bump checklist, and notes on adding new features.

---

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Releases are also published on [GitHub Releases](https://github.com/ptmplop/virtPilot/releases) - the in-dashboard self-upgrade reads from there.
