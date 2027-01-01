#!/usr/bin/env bash
# Deliberately not `set -e` — uninstall must be best-effort. A half-installed
# system (e.g. install.sh failed mid-way, or earlier uninstall ran partially)
# should not block subsequent cleanup steps. Each step guards its own preconds.
set -uo pipefail

# ─── Colours ──────────────────────────────────────────────────────────────────
BOLD='\033[1m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

log()  { echo -e "${GREEN}[✓]${NC} $*"; }
info() { echo -e "${CYAN}[→]${NC} $*"; }
warn() { echo -e "${YELLOW}[!]${NC} $*"; }
die()  { echo -e "${RED}[✗]${NC} $*" >&2; exit 1; }

# ─── Banner ───────────────────────────────────────────────────────────────────
echo -e "${BOLD}${CYAN}"
cat << 'BANNER'
  __   _      _   ___  _  _     _
  \ \ / /_ __| |_| _ \(_)| |___| |_
   \ V /| |  _|  _|  _/ | | / _ \  _|
    \_/ |_|\__|\__|_| |_|_|_\___/\__|

BANNER
echo -e "${NC}${BOLD}  VirtPilot - Uninstaller${NC}\n"

# ─── Pre-flight checks ────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  die "Run this uninstaller as root: sudo bash uninstall.sh"
fi

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_USER="virtpilot"
PUBLIC_PORT=3001
BACKEND_PORT=3002
DATA_DIR="/var/lib/virtpilot"

# ─── Flags ────────────────────────────────────────────────────────────────────
ASSUME_YES=0
REMOVE_INSTALL_DIR=0
PURGE_DEPS=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) ASSUME_YES=1 ;;
    --remove-install-dir) REMOVE_INSTALL_DIR=1 ;;
    --purge-deps) PURGE_DEPS=1 ;;
    -h|--help)
      cat << HELP
VirtPilot uninstaller

Usage: sudo bash uninstall.sh [options]

Options:
  -y, --yes              Skip the confirmation prompt
  --remove-install-dir   Also delete the project directory (${INSTALL_DIR})
  --purge-deps           Also remove QEMU, libvirt, nginx and what came with them, unless
                         other VMs or websites on this host use them
  -h, --help             Show this help
HELP
      exit 0
      ;;
    *) die "Unknown argument: $arg (try --help)" ;;
  esac
done

# ─── Before anything is touched ───────────────────────────────────────────────
# This script's own folder, which is somebody's home if they downloaded it there.
if [[ ${REMOVE_INSTALL_DIR} -eq 1 && ! ( -f "${INSTALL_DIR}/install.sh" && -f "${INSTALL_DIR}/packages/backend/package.json" ) ]]; then
  die "${INSTALL_DIR} is not VirtPilot's folder, so it won't be deleted. Run the uninstall.sh inside VirtPilot's folder, usually /usr/local/virtpilot."
fi

# Without libvirt the VMs would stay, some running, with their disks deleted from under them.
if command -v virsh >/dev/null 2>&1 && compgen -G "${DATA_DIR}/vms/*" >/dev/null \
   && ! timeout 120 virsh -c qemu:///system list >/dev/null 2>&1; then
  die "libvirt is not answering, so VirtPilot's VMs can't be removed. Nothing has been changed. See 'systemctl status libvirtd', then run this again."
fi

# A volume mounted inside the data folder, such as a NAS share for the backups, is not VirtPilot's
# to empty: it may well hold other things. Neither is a storage directory somewhere else.
VOLUMES=()
# The folder may be a link to a bigger disk, and what is mounted is listed by where it really is.
DATA_REAL="$(readlink -f "${DATA_DIR}" || echo "${DATA_DIR}")"
while read -r _ _ _ _ target _; do
  # Not from findmnt, which shows a tab or a letter with an accent as something else. Here a space is \040.
  target="$(printf '%b' "${target//\\/\\0}")"
  [[ "${target}" == "${DATA_REAL}"/* ]] && VOLUMES+=("${DATA_DIR}${target#"${DATA_REAL}"}")
done < /proc/self/mountinfo

# A path as it is under ${DATA_DIR}, whichever way it is written.
in_data_dir() {
  if [[ "$1/" == "${DATA_REAL}"/* ]]; then printf '%s\n' "${DATA_DIR}${1#"${DATA_REAL}"}"; else printf '%s\n' "$1"; fi
}
goes_with_data_dir() {
  local volume dir
  dir="$(in_data_dir "$1")"
  [[ "${dir}/" == "${DATA_DIR}"/* ]] || return 1
  for volume in "${VOLUMES[@]}"; do
    [[ "${dir}/" == "${volume}"/* ]] && return 1
  done
  return 0
}

STAYS=("${VOLUMES[@]}")
while IFS= read -r dir; do
  [[ -z "${dir}" ]] || goes_with_data_dir "${dir}" || [[ " ${STAYS[*]} " == *" ${dir} "* ]] || STAYS+=("${dir}")
done < <(
  node -e '
    const db = require(process.argv[1])(process.argv[2], { readonly: true });
    for (const { path } of db.prepare("SELECT path FROM storage_dirs").all()) console.log(path);
  ' "${INSTALL_DIR}/node_modules/better-sqlite3" "${DATA_DIR}/virtpilot.db" 2>/dev/null
  sed -n 's/^BACKUP_ROOT=//p' "${INSTALL_DIR}/packages/backend/.env" 2>/dev/null
)

# A disk is only what has changed since the template it was made from, and nothing without it. So what
# a disk that stays is built on stays too: one on such a volume, or one of a VM that isn't VirtPilot's.
# From the image's own header, as qemu-img would open whatever that names.
image_under() {
  local head at under
  head="$(od -An -v -tx1 -N20 "$1" | tr -d ' \n')"
  [[ "${head}" =~ ^514649fb[0-9a-f]{32}$ ]] || return 1
  at=$((16#${head:16:16}))
  [[ ${at} -gt 0 ]] || return 1
  under="$(tail -c "+$((at + 1))" "$1" | head -c "$((16#${head:32:8}))")"
  [[ "${under}" == /* ]] || under="$(dirname "$1")/${under}"
  realpath -ms "${under}"
}
built_on_in_data_dir() {
  local image depth
  for image in "$@"; do
    for ((depth = 0; depth < 50; depth++)); do
      image="$(image_under "${image}")" || break
      goes_with_data_dir "${image}" && [[ -e "${image}" ]] && in_data_dir "${image}"
    done
  done
}
# VirtPilot's own record of its VMs, or a hard disk under /var/lib/virtpilot/, or a cloud-init seed
# from there, whatever device it is attached as. The record is what finds a VM installed from an ISO
# onto a storage directory elsewhere: it has neither of the others, and was left without its network
# and its UEFI settings (before 2.18.0). A hand-made VM merely booting an ISO out of our isos/
# directory must not match.
is_ours() {
  local uuid device source
  uuid="$(virsh -c qemu:///system domuuid "$1" 2>/dev/null | tr -d '[:space:]')"
  [[ -n "${uuid}" ]] && grep -qsF "\"${uuid}\"" "${DATA_DIR}/vm-metadata.json" && return 0
  while read -r _ device _ source; do
    [[ "${source}" == "${DATA_DIR}"/cloud-init/* ]] && return 0
    [[ "${device}" == "disk" && "${source}" == "${DATA_DIR}"/* ]] && return 0
  done < <(virsh -c qemu:///system domblklist --details "$1" 2>/dev/null | tail -n +3)
  return 1
}
OTHER_VM_DISKS=()
while IFS= read -r dom; do
  [[ -z "${dom}" ]] && continue
  while read -r type device _target source; do
    [[ "${type}" == "file" && "${device}" == "disk" ]] && ! goes_with_data_dir "${source}" && OTHER_VM_DISKS+=("${source}")
  done < <(virsh -c qemu:///system domblklist --details "${dom}" 2>/dev/null | tail -n +3)
done < <(virsh -c qemu:///system list --all --name 2>/dev/null)
NEEDED=()
is_needed() {
  local kept
  for kept in "${NEEDED[@]}"; do [[ "${kept}" == "$1" ]] && return 0; done
  return 1
}
SILENT=0
FOUND="$(mktemp)"
(
  shopt -s nullglob
  built_on_in_data_dir "${OTHER_VM_DISKS[@]}"
  for dir in "${STAYS[@]}"; do built_on_in_data_dir "${dir}"/vms/*/*.qcow2; done
  echo "all looked at"
) > "${FOUND}" 2>/dev/null < /dev/null &
# On its own, as a share whose server is away holds up whoever looks at it, for ever on NFS.
for _ in {1..120}; do kill -0 $! 2>/dev/null || break; sleep 0.25; done
mapfile -t NEEDED < <(grep '^/' "${FOUND}" | sort -u)
if [[ "$(tail -n 1 "${FOUND}")" != "all looked at" ]]; then
  SILENT=1
  [[ -d "${DATA_DIR}/templates" ]] && NEEDED+=("${DATA_DIR}/templates")
fi
rm -f "${FOUND}"

# libvirt can't stop a VM whose disk doesn't answer, and waits with it: for ever on NFS, and with half
# of VirtPilot removed. Any answer will do, an error too.
answers() {
  dd if="$1" bs=4096 count=1 iflag=direct > /dev/null 2>&1 < /dev/null &
  for _ in {1..20}; do kill -0 $! 2>/dev/null || return 0; sleep 0.25; done
  return 1
}
if [[ ${SILENT} -eq 1 ]]; then
  STUCK=()
  while IFS= read -r dom; do
    [[ -z "${dom}" ]] && continue
    is_ours "${dom}" || continue
    while read -r type device _target source; do
      [[ "${type}" == "file" && "${device}" == "disk" ]] || continue
      answers "${source}" || { STUCK+=("${dom}"); break; }
    done < <(virsh -c qemu:///system domblklist --details "${dom}" 2>/dev/null | tail -n +3)
  done < <(virsh -c qemu:///system list --name 2>/dev/null)
  if [[ ${#STUCK[@]} -gt 0 ]]; then
    die "The storage under these running VMs is not answering, so they can't be stopped: $(printf '%s, ' "${STUCK[@]}" | sed 's/, $//'). Nothing has been changed. Bring the storage back, or restart this host without it, and run this again."
  fi
fi

# ─── Confirmation ─────────────────────────────────────────────────────────────
echo -e "${YELLOW}This will remove:${NC}"
echo "  • virtpilot systemd service and unit file"
echo "  • All libvirt networks named virtpilot-* (defined by VirtPilot)"
echo "  • Every VM made with VirtPilot, running or not, and its disks under ${DATA_DIR}"
echo "  • VXLAN tunnels (interfaces named vpx*) and managed bridges (vp<N>)"
echo "  • VMs' firewall rules and port forwards (iptables VP-* chains and virtpilot-* rules,"
echo "    and the nftables table bridge virtpilot)"
echo "  • The libvirt hook /etc/libvirt/hooks/qemu.d/virtpilot-firewall"
echo "  • What NetworkManager was told, in /etc/NetworkManager/conf.d/virtpilot.conf"
echo "  • /etc/nginx/sites-{available,enabled}/virtpilot"
echo "  • UFW rules for ports ${PUBLIC_PORT}/${BACKEND_PORT}"
echo "  • /etc/sudoers.d/virtpilot and /etc/sysctl.d/00-virtpilot.conf"
echo "  • The passthrough helper and its boot unit; devices kept for VMs go back to"
echo "    the host and SR-IOV virtual functions are switched off"
echo "  • The ${SERVICE_USER} system user"
echo "  • /var/lib/virtpilot and everything inside it (VM disks, ISOs, templates,"
echo "    cloud-init seeds, backups, TLS cert)"
[[ ${REMOVE_INSTALL_DIR} -eq 1 ]] && echo "  • The install directory ${INSTALL_DIR}"
[[ ${PURGE_DEPS} -eq 1 ]]        && echo "  • apt packages: qemu-*, libvirt-*, virtinst, ovmf, swtpm*, genisoimage, nginx"
[[ ${PURGE_DEPS} -eq 1 ]]        && echo "    (not from under other VMs or websites on this host; Node.js, the build tools and
    the settings in /etc/nginx and /etc/libvirt stay, as other things may use them)"
if [[ ${#STAYS[@]} -gt 0 ]]; then
  echo ""
  echo -e "${YELLOW}This stays as it is, with the VM disks, templates, ISOs and backups on it:${NC}"
  printf '  • %s\n' "${STAYS[@]}"
fi
if [[ ${SILENT} -eq 1 && ${#NEEDED[@]} -gt 0 ]]; then
  echo ""
  echo -e "${YELLOW}Not all of that is answering, so which templates the disks on it are built on can't be told.${NC}"
  echo "  • ${DATA_DIR}/templates stays, with everything in it"
elif [[ ${#NEEDED[@]} -gt 0 ]]; then
  echo ""
  echo -e "${YELLOW}So does this, as a disk that stays is built on it and can't be read without:${NC}"
  printf '  • %s\n' "${NEEDED[@]}"
fi
echo ""

if [[ ${ASSUME_YES} -ne 1 ]]; then
  if [[ ! -r /dev/tty ]]; then
    die "No TTY available for confirmation prompt. Pass -y to skip."
  fi
  read -rp "Continue? Type 'yes' to confirm: " confirm < /dev/tty
  if [[ "${confirm}" != "yes" ]]; then
    die "Aborted."
  fi
fi

# ─── 1. Stop & remove systemd service ─────────────────────────────────────────
info "Stopping virtpilot service..."
systemctl stop virtpilot 2>/dev/null || true
systemctl disable virtpilot 2>/dev/null || true
if [[ -f /etc/systemd/system/virtpilot.service ]]; then
  rm -f /etc/systemd/system/virtpilot.service
  systemctl daemon-reload
  log "Removed virtpilot.service"
fi

# ─── 2. Remove VMs created by VirtPilot ───────────────────────────────────────
# Identification (is_ours) and deletion are deliberately two different tests.
#
# Deletion: only the disks that go with /var/lib/virtpilot/. Never
# --remove-all-storage; the rest stay and are reported so the operator can
# reclaim the space themselves.
MANAGED_BRIDGES=()
if command -v virsh >/dev/null 2>&1; then
  info "Looking for VMs created by VirtPilot..."
  while IFS= read -r dom; do
    [[ -z "$dom" ]] && continue
    is_ours "$dom" || continue
    # domblklist --details gives us "Type Device Target Source" per block
    # device, which is far less error-prone than parsing dumpxml.
    VP_DISKS=()
    OTHER_DISKS=()
    while read -r _type device _target source; do
      [[ "$device" == "disk" && -n "$source" && "$source" != "-" ]] || continue
      if goes_with_data_dir "$source"; then
        VP_DISKS+=("$source")
      else
        OTHER_DISKS+=("$source")
      fi
    done < <(virsh -c qemu:///system domblklist --details "$dom" 2>/dev/null | tail -n +3)

    info "  Removing VM: $dom (${#VP_DISKS[@]} disk(s))"
    virsh -c qemu:///system destroy "$dom" >/dev/null 2>&1 || true
    # --nvram drops the per-domain UEFI vars file, and libvirt refuses a VM with snapshots,
    # checkpoints of incremental backups or a saved state without the others: such VMs stayed
    # defined with their disks gone (before 2.18.0). Deliberately no --remove-all-storage: that
    # deletes every disk libvirt knows about, including ones the installer never created.
    if ! said="$(virsh -c qemu:///system undefine --nvram --managed-save --snapshots-metadata --checkpoints-metadata "$dom" 2>&1 >/dev/null)"; then
      warn "  $dom is still defined: ${said//$'\n'/ }"
    fi
    if [[ ${#VP_DISKS[@]} -gt 0 ]]; then
      for disk in "${VP_DISKS[@]}"; do
        is_needed "$(in_data_dir "${disk}")" || rm -f "$disk"
      done
    fi
    if [[ ${#OTHER_DISKS[@]} -gt 0 ]]; then
      warn "  $dom had disk(s) on other storage - left in place, remove manually if unwanted:"
      for disk in "${OTHER_DISKS[@]}"; do
        warn "    ${disk}"
      done
    fi
  done < <(virsh -c qemu:///system list --all --name 2>/dev/null)

  # ─── 3. Remove virtpilot-* libvirt networks ─────────────────────────────────
  # Which vp<N> bridges are VirtPilot's is asked of these networks, before they go: an OS
  # bridge can be called vp<N> too, attached with "Existing OS bridge", and it stays.
  while IFS= read -r net; do
    [[ "$net" == virtpilot-* ]] || continue
    br="$(virsh -c qemu:///system net-dumpxml --inactive "$net" 2>/dev/null | sed -n "s/.*<bridge name='\(vp[0-9]*\)'.*/\1/p")"
    [[ -n "$br" ]] && MANAGED_BRIDGES+=("$br")
  done < <(virsh -c qemu:///system net-list --all --name 2>/dev/null)

  # A managed bridge's NIC first, while the bridge still says which one it is: only a
  # real device, which VirtPilot put there and brought up. VMs' taps are gone by now.
  for br in "${MANAGED_BRIDGES[@]}"; do
    for port in "/sys/class/net/${br}/brif/"*; do
      [[ -e "${port}" ]] || continue
      nic="$(basename "${port}")"
      if [[ -e "/sys/class/net/${nic}/device" ]]; then
        ip link set "${nic}" nomaster 2>/dev/null || warn "Could not take ${nic} off its bridge"
        # Not with something else on it: the host may be reached through a VLAN on this NIC.
        compgen -G "/sys/class/net/${nic}/upper_*" >/dev/null || ip link set "${nic}" down 2>/dev/null || true
      fi
    done
  done

  info "Removing virtpilot-* libvirt networks..."
  while IFS= read -r net; do
    [[ -z "$net" ]] && continue
    if [[ "$net" == virtpilot-* ]]; then
      info "  Removing network: $net"
      virsh -c qemu:///system net-destroy "$net" >/dev/null 2>&1 || true
      virsh -c qemu:///system net-autostart --disable "$net" >/dev/null 2>&1 || true
      virsh -c qemu:///system net-undefine "$net" >/dev/null 2>&1 || true
    fi
  done < <(virsh -c qemu:///system net-list --all --name 2>/dev/null)
fi

# ─── 3b. Remove VXLAN tunnels ─────────────────────────────────────────────────
# Named vpx<ID>, and nothing else makes those; their bridges went with the libvirt
# networks above. Before the firewall chains below: an up tunnel listens on UDP from
# anywhere, and VP-VXLAN is what keeps strangers off it.
while IFS= read -r dev; do
  if [[ "${dev}" =~ ^vpx[0-9]+$ ]]; then
    ip link delete "${dev}" 2>/dev/null || warn "Could not remove the VXLAN interface ${dev}"
  fi
done < <(ip -o link show type vxlan 2>/dev/null | awk -F': ' '{print $2}' | cut -d@ -f1)

# ─── 3c. Remove managed bridges libvirt didn't own ────────────────────────────
# Made before 2.16.3 and not yet through a boot: libvirt's network was only defined,
# so taking it away left the bridge here.
for br in "${MANAGED_BRIDGES[@]}"; do
  [[ -d "/sys/class/net/${br}/bridge" ]] || continue
  ip link delete "${br}" 2>/dev/null || warn "Could not remove the bridge ${br}"
done

# ─── 4. Remove the iptables rules ─────────────────────────────────────────────
# The backend creates VP-IN-{vm} / VP-OUT-{vm} / VP-VXLAN chains and references
# them from built-in chains (FORWARD, INPUT), and tags each port forward's rules
# with a comment, virtpilot-{id}. Atomic approach: dump the ruleset, strip every
# line that is one of these (chain declarations, rules inside them, and -j
# references), then restore. Cleaner than chasing -D rule-by-rule.
OUR_RULES='VP-(IN-|OUT-|VXLAN)|--comment "?virtpilot-'
# Not a pipe into `grep -q`, which stops reading at the first match: what is still writing then fails, and with
# pipefail so does the test. With Docker's rules beside ours that was most of the time, and ours stayed (measured).
if command -v iptables >/dev/null 2>&1 && [[ "$(iptables-save 2>/dev/null)" =~ ${OUR_RULES} ]]; then
  info "Removing VirtPilot iptables rules..."
  TMP_RULES="$(mktemp)"
  if iptables-save 2>/dev/null | grep -vE "${OUR_RULES}" > "${TMP_RULES}"; then
    iptables-restore < "${TMP_RULES}" 2>/dev/null \
      || warn "iptables-restore failed; check iptables-save manually"
  fi
  rm -f "${TMP_RULES}"
  log "VMs' firewall rules and port forwards removed"
fi

# ─── 5. nginx site ────────────────────────────────────────────────────────────
if [[ -L /etc/nginx/sites-enabled/virtpilot || -f /etc/nginx/sites-enabled/virtpilot ]]; then
  rm -f /etc/nginx/sites-enabled/virtpilot
fi
if [[ -f /etc/nginx/sites-available/virtpilot ]]; then
  rm -f /etc/nginx/sites-available/virtpilot
  log "Removed nginx site"
fi
# Only there with nginx.org's own package, and so are the two folders.
if [[ -f /etc/nginx/conf.d/virtpilot.conf ]]; then
  rm -f /etc/nginx/conf.d/virtpilot.conf
  rmdir /etc/nginx/sites-enabled /etc/nginx/sites-available 2>/dev/null || true
fi
if command -v nginx >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx 2>/dev/null || true
  else
    warn "nginx config invalid after removal - left running, please inspect /etc/nginx"
  fi
fi

# ─── 6. UFW rules ─────────────────────────────────────────────────────────────
if command -v ufw >/dev/null 2>&1 && [[ "$(LC_ALL=C LANGUAGE='' ufw status 2>/dev/null)" == *'Status: active'* ]]; then
  ufw delete allow ${PUBLIC_PORT}/tcp >/dev/null 2>&1 || true
  ufw delete deny  ${BACKEND_PORT}/tcp >/dev/null 2>&1 || true
fi

# ─── 7. sudoers ───────────────────────────────────────────────────────────────
rm -f /etc/sudoers.d/virtpilot

# The limit itself stays raised until the next restart, as other VMs may be running on it.
rm -f /etc/sysctl.d/00-virtpilot.conf

# ─── 7b. Passthrough helper ───────────────────────────────────────────────────
# After the VMs are gone, so nothing still holds a device the host takes back.
if [[ -x /usr/local/sbin/virtpilot-passthrough ]]; then
  /usr/local/sbin/virtpilot-passthrough reset >/dev/null 2>&1 || warn "Some passthrough settings could not be undone; see /etc/virtpilot/passthrough.conf"
fi
# Stopped too: it counts as active from boot on, and systemd would still say so of a new install.
systemctl disable --now --quiet virtpilot-passthrough.service 2>/dev/null || true
rm -f /etc/systemd/system/virtpilot-passthrough.service /usr/local/sbin/virtpilot-passthrough /etc/modules-load.d/virtpilot.conf
rmdir /etc/virtpilot 2>/dev/null || true
systemctl daemon-reload
log "Removed the passthrough helper"

# ─── 8. Detach libvirt-qemu from the virtpilot group ──────────────────────────
# install.sh added libvirt-qemu to the ${SERVICE_USER} group so qemu could
# traverse the 750-mode storage tree. Drop that membership before deleting the
# group with userdel below; otherwise the group hangs around as a stale GID.
if [[ " $(id -nG libvirt-qemu 2>/dev/null) " == *" ${SERVICE_USER} "* ]]; then
  gpasswd -d libvirt-qemu "${SERVICE_USER}" >/dev/null 2>&1 || true
fi

# ─── 9. Remove the service user ───────────────────────────────────────────────
if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  # Best-effort kill of anything still running as the service user. The systemd
  # stop above should have caught the backend, but a stuck console pty or
  # leftover npm process from the build phase could still be holding the uid.
  pkill -u "${SERVICE_USER}" 2>/dev/null || true
  sleep 1
  pkill -9 -u "${SERVICE_USER}" 2>/dev/null || true
  userdel "${SERVICE_USER}" 2>/dev/null || true
  groupdel "${SERVICE_USER}" 2>/dev/null || true
  log "Removed ${SERVICE_USER} user"
fi

# ─── 10. /var/lib/virtpilot ───────────────────────────────────────────────────
# All but the volumes mounted inside it, and what disks that stay are built on. rm's own two options are
# only the second net, as they don't notice a folder of the same disk mounted there with "bind". Names are
# compared before anything is looked at: a share whose server is away would hold this up for ever.
remove_the_rest() {
  local entry kept holds_one
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    holds_one=0
    for kept in "${VOLUMES[@]}" "${NEEDED[@]}"; do
      [[ "${kept}" == "${entry}" ]] && continue 2
      [[ "${kept}" == "${entry}"/* ]] && holds_one=1
    done
    if [[ ${holds_one} -eq 1 ]]; then
      # What a link leads to is in another folder, and isn't gone through.
      [[ -L "${entry}" ]] || remove_the_rest "${entry}"
    elif [[ -e "${entry}" || -L "${entry}" ]]; then
      rm -rf --one-file-system --preserve-root=all "${entry}"
    fi
  done
  rmdir "$1" 2>/dev/null || true
}
if [[ -d "${DATA_DIR}" ]]; then
  remove_the_rest "${DATA_DIR}"
  if [[ ! -d "${DATA_DIR}" ]]; then
    log "Removed ${DATA_DIR}"
  elif [[ $((${#VOLUMES[@]} + ${#NEEDED[@]})) -gt 0 ]]; then
    log "Removed ${DATA_DIR}, except what is named above"
  else
    log "Emptied ${DATA_DIR}"
  fi
  # The user they belonged to is gone, and with its group the way QEMU got at them: a VM that isn't
  # VirtPilot's may still have a disk on one.
  QEMU_GROUP="$(id -gn libvirt-qemu 2>/dev/null || echo root)"
  for kept in "${NEEDED[@]}"; do
    chown -R "root:${QEMU_GROUP}" "${kept}" && chmod -R u=rwX,g=rX,o= "${kept}"
    while [[ "${kept}" == "${DATA_DIR}"/* ]]; do
      kept="$(dirname "${kept}")"
      chown root:root "${kept}" && chmod 0711 "${kept}"
    done
  done
fi

# ─── VM firewalls across a bridge ─────────────────────────────────────────────
if command -v nft >/dev/null 2>&1 && nft list table bridge virtpilot >/dev/null 2>&1; then
  nft delete table bridge virtpilot && log "nftables table bridge virtpilot removed"
fi
# A network card that was a bridge's goes back to NetworkManager with this.
if [[ -e /etc/NetworkManager/conf.d/virtpilot.conf ]]; then
  rm -f /etc/NetworkManager/conf.d/virtpilot.conf
  if systemctl is-active --quiet NetworkManager; then nmcli general reload conf >/dev/null 2>&1 || true; fi
  log "Removed what NetworkManager was told"
fi
if [[ -e /etc/libvirt/hooks/qemu.d/virtpilot-firewall ]]; then
  rm -f /etc/libvirt/hooks/qemu.d/virtpilot-firewall
  rmdir /etc/libvirt/hooks/qemu.d 2>/dev/null || true
  log "Removed the libvirt firewall hook"
fi

# ─── 11. Restart libvirtd ─────────────────────────────────────────────────────
# libvirtd cached the libvirt-qemu group memberships at startup. Restart so it
# forgets the now-deleted ${SERVICE_USER} group and doesn't log warnings about
# missing supplementary groups on subsequent VM starts.
if systemctl is-active --quiet libvirtd 2>/dev/null; then
  systemctl restart libvirtd 2>/dev/null || true
fi

# ─── 12. git safe.directory entry ─────────────────────────────────────────────
# In root's own file up to 2.18.2, too. A file that only had this in it was VirtPilot's.
for where in --system --global; do
  git config "$where" --fixed-value --unset-all safe.directory "${INSTALL_DIR}" 2>/dev/null || true
done
for file in /etc/gitconfig "${HOME:-/root}/.gitconfig"; do
  if [[ -f "$file" && ! -L "$file" && ! -s "$file" ]]; then rm -f "$file"; fi
done

# ─── 13. (optional) Remove the install directory ──────────────────────────────
# Left by scripts/build.sh if the host went down in the middle of it.
rm -rf "$(dirname "${INSTALL_DIR}")/.virtpilot-build"
if [[ ${REMOVE_INSTALL_DIR} -eq 1 && -d "${INSTALL_DIR}" ]]; then
  # cd out before rm — bash holds this script open, but rm'ing the cwd that the
  # current shell still references makes some subsequent commands behave oddly.
  cd /
  rm -rf "${INSTALL_DIR}"
  log "Removed ${INSTALL_DIR}"
fi

# ─── 14. (optional) Purge apt deps ────────────────────────────────────────────
# Deliberately conservative: only the packages directly tied to running VMs
# and serving the dashboard. We do NOT purge curl/openssl/ca-certificates/
# gnupg/build-essential/python3 — those are general system packages the
# operator likely uses for other things, and yanking them can break the host.
# nodejs is also left alone for the same reason, and so is bridge-utils, which the
# host's own bridges may need at its next boot. What autoremove takes keeps its settings:
# purging nginx-common deletes all of /etc/nginx, a site somebody switched off included.
if [[ ${PURGE_DEPS} -eq 1 ]]; then
  PURGE=(genisoimage)
  if [[ -n "$(virsh -c qemu:///system list --all --name 2>/dev/null | tr -d '[:space:]')" ]]; then
    warn "This host has other VMs, so QEMU and libvirt stay installed."
  else
    # libvirt's package goes without stopping its networks: the bridge of `default` and its two dnsmasq then stay until
    # the next restart, when nothing brings them back. One that something is on, a container say, is left to it.
    while IFS= read -r net; do
      br="$(virsh -c qemu:///system net-dumpxml "$net" 2>/dev/null | sed -n "s/.*<bridge name='\([^']*\)'.*/\1/p")"
      [[ -n "$br" && -z "$(ls -A "/sys/class/net/$br/brif" 2>/dev/null)" ]] && virsh -c qemu:///system net-destroy "$net" >/dev/null 2>&1
    done < <(virsh -c qemu:///system net-list --name 2>/dev/null | grep .)
    # qemu-kvm is only another name for qemu-system-x86, and purging it by that name does nothing.
    PURGE+=(qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst ovmf swtpm swtpm-tools)
  fi
  # A website can be in nginx.conf itself, or anywhere that one includes. nginx only shows what it has if there is no
  # fault in it, and one that somebody's site has is no reason to take nginx from under it.
  if [[ -n "$(find /etc/nginx/sites-enabled /etc/nginx/conf.d -mindepth 1 2>/dev/null)" ]]; then
    warn "nginx serves other sites on this host, so it stays installed."
  elif command -v nginx >/dev/null 2>&1 && ! nginx -t >/dev/null 2>&1; then
    warn "nginx does not take its own configuration (nginx -t), which may have other sites in it, so it stays installed."
  elif nginx -T 2>/dev/null | grep -cE '^[[:space:]]*server[[:space:]]*(\{|$)' >/dev/null; then
    warn "nginx serves other sites on this host, so it stays installed."
  else
    PURGE+=(nginx)
  fi
  info "Purging apt packages installed by VirtPilot..."
  if DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 -y -qq purge "${PURGE[@]}" \
     && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 -y -qq autoremove; then
    log "Purged apt packages: ${PURGE[*]}"
  else
    warn "apt could not remove all of them: ${PURGE[*]}. Its reason is above."
  fi
fi

# ─── Summary ──────────────────────────────────────────────────────────────────
echo ""
echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${BOLD}  VirtPilot has been uninstalled.${NC}"
echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
if [[ ${#STAYS[@]} -gt 0 ]]; then
  echo "  Left as they were, with the VM disks, templates, ISOs and backups on them:"
  printf '    %s\n' "${STAYS[@]}"
fi
if [[ ${#NEEDED[@]} -gt 0 ]]; then
  echo "  Left for the disks that are built on it. Delete it once none of them is needed any more:"
  printf '    %s\n' "${NEEDED[@]}"
fi
[[ ${REMOVE_INSTALL_DIR} -ne 1 ]] && echo -e "  Project directory left in place: ${CYAN}${INSTALL_DIR}${NC}"
if [[ ${PURGE_DEPS} -ne 1 ]]; then
  echo -e "  apt packages (qemu-*, libvirt-*, nginx, ...) left installed."
  echo -e "  Re-run with ${CYAN}--purge-deps${NC} to remove them."
else
  echo "  Node.js with its package source, the build tools and the settings in /etc/nginx and"
  echo "  /etc/libvirt were left, as other things on this host may use them."
fi
echo ""
