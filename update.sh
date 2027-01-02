#!/usr/bin/env bash
set -euo pipefail

# A stricter one, which hardened hosts give root, would keep what is written here from those who need it, apt for one.
umask 022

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

# Ubuntu upgrades itself in the background, often right after a first boot, and apt gives up at once
# when it finds that at work.
apt_install() { apt-get -o DPkg::Lock::Timeout=600 install -y -qq "$@"; }
# Repairing a partition after a power cut can cost systemd its mount (measured on 24.04). What a package
# writes to /boot would go into the folder underneath then, where nothing that starts the host looks.
mount_boot() {
  local dir
  for dir in /boot /boot/efi; do
    findmnt -n --fstab "${dir}" >/dev/null 2>&1 || continue
    mountpoint -q "${dir}" && continue
    warn "${dir} is not mounted. Mounting it..."
    mount "${dir}" || warn "${dir} could not be mounted. Before this host is restarted, see to that."
  done
}
# apt does nothing at all until an upgrade that was cut short, by a power cut for one, has been finished.
finish_packages() {
  apt-get -qq -o DPkg::Lock::Timeout=600 check && return
  warn "An earlier package upgrade was cut short on this host. Finishing that first..."
  local keep=(-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
  dpkg --force-confdef --force-confold --configure -a || true
  apt-get -o DPkg::Lock::Timeout=600 "${keep[@]}" -y -qq --fix-broken install || true
}

# ─── Pre-flight ───────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  die "Run as root: sudo bash update.sh"
fi

FORCE=false
# Set by the re-exec below; means "the source tree is already current, don't
# hand off again". Not for operators to pass by hand.
PHASE2=false
# Set by VirtPilot when it starts and finds that this script has yet to finish: only the check of the boot image.
BOOT_IMAGE_ONLY=false
for arg in "$@"; do
  [[ "$arg" == "--force" ]] && FORCE=true
  [[ "$arg" == "--phase2" ]] && PHASE2=true
  [[ "$arg" == "--boot-image" ]] && BOOT_IMAGE_ONLY=true
done

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Which version this script, or install.sh, last finished. What is built says which it is long before
# the rest is done. VirtPilot reads this too, and offers to finish what isn't.
FINISHED_FILE="${INSTALL_DIR}/.installed-version"

# has_drivers <boot image>   Says no only of one that could be read. Ubuntu leaves its drivers out of what
# is compressed, so a name is found at once. lsinitramfs finds them anywhere, but takes half a minute over
# a thousand of them.
has_drivers() {
  local inside
  if LC_ALL=C grep -qaE '/modules/[^/]+/kernel/[[:alnum:]/_.-]+\.ko' "$1"; then return 0; fi
  inside="$(lsinitramfs "$1" 2>/dev/null)" || return 0
  [[ -z "${inside}" || "${inside}" =~ \.ko ]]
}

# Before 2.18.0 the dashboard's "Upgrade all" ran apt in the service's sandbox, where /lib/modules is
# empty. A package that has the initramfs rebuilt then had it built without a single driver. Nothing
# shows until the next boot, when a host whose root disk needs one (SATA, NVMe, RAID) stops at
# "Gave up waiting for root file system device". This runs outside that sandbox.
heal_initramfs() {
  command -v lsinitramfs >/dev/null 2>&1 && command -v update-initramfs >/dev/null 2>&1 || return 0
  local image version
  for image in /boot/initrd.img-*; do
    version="${image#/boot/initrd.img-}"
    # Only one of a kernel that has modules.
    [[ -n "$(find "/lib/modules/${version}/kernel" -name '*.ko*' -print -quit 2>/dev/null)" ]] || continue
    has_drivers "${image}" && continue
    warn "${image} holds no drivers, so this host might not have started again. Rebuilding it..."
    # Not while a package has one built: both would write to the same file.
    for _ in {1..120}; do
      pgrep -x 'dpkg|update-initramf|mkinitramfs' >/dev/null || break
      sleep 5
    done
    if update-initramfs -u -k "${version}" >/dev/null 2>&1 && has_drivers "${image}"; then
      log "Rebuilt ${image}"
    else
      warn "Could not rebuild ${image}. Before this host is restarted, run: update-initramfs -u -k ${version}"
    fi
  done
}

if [[ "${BOOT_IMAGE_ONLY}" == true ]]; then
  mount_boot
  heal_initramfs
  exit 0
fi

echo -e "${BOLD}  VirtPilot - Update${NC}\n"
info "Project root: ${INSTALL_DIR}"

# ─── Pull latest ──────────────────────────────────────────────────────────────
info "Pulling latest changes..."
cd "$INSTALL_DIR"
# One at a time, whoever starts it.
exec 9<"${INSTALL_DIR}"
flock -n 9 || die "VirtPilot is being upgraded already."

# install.sh chowns the repo to the unprivileged virtpilot user. update.sh runs
# as root (via systemd-run from the dashboard), so git would refuse to touch
# the now-non-root-owned tree. Pass safe.directory inline via `-c` on every
# invocation — robust against whichever .gitconfig HOME ends up resolving to
# in the systemd-run environment.
# Without its pager, which in a terminal waits for a key when there is much to show.
GIT_SAFE=(git --no-pager -c "safe.directory=$INSTALL_DIR")
# For whoever uses git on it as root. In place of the ones there are: every upgrade before 2.18.3 added another.
git config --system --fixed-value --replace-all safe.directory "$INSTALL_DIR" "$INSTALL_DIR" 2>/dev/null || true
# Under a strict umask these were written for root alone until 2.18.4. Nobody else can use git then, VirtPilot included,
# and the dashboard sees no Node.js updates.
chmod -f a+r /etc/gitconfig /etc/apt/keyrings/nodesource.gpg /etc/apt/sources.list.d/nodesource.list || true

# Force the working tree onto origin/main, regardless of how the host got into
# its current state. The previous `git pull --ff-only` flow assumed the repo
# was on a tracking branch — but bootstrap.sh pins fresh installs to the
# latest release tag (`git checkout v<release>` → detached HEAD), and
# `npm install` below rewrites package-lock.json on every run. Either alone
# blocks `pull --ff-only`. A hard reset to origin/main recovers from:
#   • detached HEAD from the bootstrap pin
#   • tracked-file drift (package-lock.json, anything edited in place)
#   • a stale local `main` branch that diverged from origin
# Operator state lives outside git (STORAGE_ROOT, .env, .ssh/, node_modules)
# and is therefore untouched. Per CLAUDE.md this is not a dev checkout, so
# discarding tracked-file edits is the right behaviour.
# git may go on tidying up in the background after this, and would keep the lock with it.
"${GIT_SAFE[@]}" fetch --tags --prune origin 9<&-

if ! "${GIT_SAFE[@]}" show-ref --verify --quiet refs/remotes/origin/main; then
  die "origin/main not found - remote unreachable or repository misconfigured"
fi

BEFORE=$("${GIT_SAFE[@]}" rev-parse HEAD)

CURRENT=$("${GIT_SAFE[@]}" symbolic-ref --short --quiet HEAD || echo "(detached)")
if [[ "$CURRENT" != "main" ]]; then
  warn "On '$CURRENT' (expected 'main') - switching back to main"
fi
# -f is load-bearing. Without it `checkout -B` refuses whenever a tracked file
# has local modifications that the switch would overwrite — which is precisely
# the "tracked-file drift" case above, and `npm install` rewriting
# package-lock.json creates it on every single run. Worse, the failure was
# silent: output went to /dev/null and `set -e` exited with no message, so the
# dashboard's update just stopped after "Pulling latest changes..." with
# nothing to show for it.
if ! "${GIT_SAFE[@]}" checkout -f -B main origin/main >/dev/null 2>&1; then
  die "Could not move the working tree onto origin/main. Inspect with: git -C ${INSTALL_DIR} status"
fi
"${GIT_SAFE[@]}" reset --hard origin/main >/dev/null

AFTER=$("${GIT_SAFE[@]}" rev-parse HEAD)

# Compare what's on disk in source vs. what was last built. The build step
# writes packages/{backend,frontend}/dist/.version on every successful build,
# so a mismatch means dist/ is stale relative to source — even when no new
# commits were fetched (e.g. an operator hand-rolled the source forward, or
# a previous update.sh aborted between `git reset --hard` and `npm run build`
# leaving a half-applied state). Without this check, the early-exit below
# would silently skip the rebuild and the dashboard's "wait for backend"
# poll would time out: source says v2.3.4, running service still on v2.3.2.
SOURCE_VERSION=$(node -p "require('${INSTALL_DIR}/packages/backend/package.json').version" 2>/dev/null || echo unknown-source)
BUILT_VERSION=$(cat "${INSTALL_DIR}/packages/backend/dist/.version" 2>/dev/null || echo unbuilt)
FINISHED_VERSION=$(cat "${FINISHED_FILE}" 2>/dev/null || echo none)

if [[ "$BEFORE" == "$AFTER" ]]; then
  if [[ "$FORCE" == true ]]; then
    warn "Already up to date - rebuilding anyway (--force)"
  elif [[ "$SOURCE_VERSION" != "$BUILT_VERSION" ]]; then
    warn "Source unchanged but built artefacts (${BUILT_VERSION}) lag source (v${SOURCE_VERSION}) - rebuilding"
  elif [[ "$SOURCE_VERSION" != "$FINISHED_VERSION" ]]; then
    warn "v${SOURCE_VERSION} is here, but its upgrade was not finished on this host - doing it again"
  else
    log "Already up to date ($("${GIT_SAFE[@]}" rev-parse --short HEAD), built v${BUILT_VERSION})"
    exit 0
  fi
else
  log "Updated $("${GIT_SAFE[@]}" rev-parse --short "$BEFORE") → $("${GIT_SAFE[@]}" rev-parse --short "$AFTER")"
  "${GIT_SAFE[@]}" log --oneline "${BEFORE}..${AFTER}"
  echo ""
fi

rm -f "${FINISHED_FILE}"

# ─── Hand off to the version we just pulled ──────────────────────────────────
# Everything above ran from the update.sh that was already on disk — the
# *previous* release's. That is why a release could never carry a migration
# covering itself: by the time the new script existed, the old one had already
# decided what to do. It is what made 2.6.0 lock operators out of their own
# dashboards.
#
# So once the working tree has actually moved, re-exec the update.sh we just
# pulled and let it do the real work. From here on, a release's own migrations
# run during that release's upgrade.
#
# --force matters: in the second pass nothing is left to pull, so BEFORE ==
# AFTER, and without it a commit that didn't change the version number would
# take the "already up to date" exit and skip the rebuild entirely.
if [[ "$PHASE2" == false && "$BEFORE" != "$AFTER" ]]; then
  info "Handing off to the updated update.sh…"
  exec bash "${INSTALL_DIR}/update.sh" --phase2 --force
fi

trap 'warn "The upgrade stopped before its end. The version from before runs on. Starting the upgrade again does all of it."' EXIT

# ─── APT packages ─────────────────────────────────────────────────────────────
# Never stop to ask (see install.sh): this runs inside a transient unit with
# no terminal at all.
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
info "Ensuring system packages are present..."
mount_boot
finish_packages
apt_install \
  ovmf \
  swtpm \
  swtpm-tools \
  qemu-utils \
  pciutils
# Before taking a static pool's address, VirtPilot asks who answers for it. The two arping packages
# conflict, so one an administrator chose stays. The pool works without it, so nothing fails here.
command -v arping >/dev/null 2>&1 || apt_install iputils-arping || warn "Could not install iputils-arping: static pools can't check an address is free before taking it"
# A VM's firewall across a bridge is an nftables table. Ubuntu Server has it unless it was removed.
command -v nft >/dev/null 2>&1 || apt_install nftables || warn "Could not install nftables: VM firewalls can't filter traffic at a VM's NICs"
# Lets a VM keep its open connections when its rules first go on at its NICs.
command -v conntrack >/dev/null 2>&1 || apt_install conntrack || warn "Could not install conntrack: a VM's open connections may drop when its rules are first applied"
log "System packages verified"

# ─── The boot image ──────────────────────────────────────────────────────────
heal_initramfs

# ─── Storage directories (idempotent) ────────────────────────────────────────
STORAGE_ROOT="${STORAGE_ROOT:-/var/lib/virtpilot}"
mkdir -p "${STORAGE_ROOT}/backups"

# ─── TLS self-signed certificate (idempotent — generates only if missing) ────
TLS_DIR="${STORAGE_ROOT}/tls"
mkdir -p "${TLS_DIR}"
chmod 700 "${TLS_DIR}"

if [[ ! -f "${TLS_DIR}/cert.pem" || ! -f "${TLS_DIR}/key.pem" ]]; then
  HOST_NAME="$(hostname -f 2>/dev/null || hostname)"
  PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  PRIMARY_IP="${PRIMARY_IP:-127.0.0.1}"
  if [[ -z "${HOST_NAME}" || "${HOST_NAME}" == "test" ]]; then
    HOST_NAME="${PRIMARY_IP}"
  fi
  info "Generating self-signed TLS certificate (10 year validity, CN=${HOST_NAME})..."
  openssl req -x509 -nodes -newkey rsa:2048 \
    -keyout "${TLS_DIR}/key.pem" \
    -out "${TLS_DIR}/cert.pem" \
    -days 3650 \
    -subj "/CN=${HOST_NAME}" \
    -addext "subjectAltName=DNS:${HOST_NAME},DNS:localhost,IP:${PRIMARY_IP},IP:127.0.0.1" \
    >/dev/null 2>&1
  chmod 600 "${TLS_DIR}/key.pem"
  chmod 644 "${TLS_DIR}/cert.pem"
  log "TLS certificate generated at ${TLS_DIR}/"
fi
# If nginx is fronting the backend, the cert needs to be group-readable by www-data.
if [[ -e /etc/nginx/sites-enabled/virtpilot ]]; then
  chgrp www-data "${TLS_DIR}/key.pem" 2>/dev/null || true
  chmod 640 "${TLS_DIR}/key.pem"
fi

# ─── .env compat shim for installs that pre-date the v1.21 hardening ─────────
# Older .env files don't have BIND_ADDRESS at all. The new backend defaults to
# 127.0.0.1, which would silently make the dashboard unreachable on a public
# IP after upgrade. Detect the pre-1.21 layout and add the right defaults so
# the operator's existing access stays intact.
ENV_FILE="${INSTALL_DIR}/packages/backend/.env"
if [[ -f "${ENV_FILE}" ]] && ! grep -q '^BIND_ADDRESS=' "${ENV_FILE}"; then
  if [[ -e /etc/nginx/sites-enabled/virtpilot ]]; then
    info "Existing nginx site detected - pinning backend to 127.0.0.1:3002 plain HTTP"
    echo "BIND_ADDRESS=127.0.0.1" >> "${ENV_FILE}"
    sed -i 's|^PORT=.*|PORT=3002|' "${ENV_FILE}"
    sed -i 's|^TLS_CERT_PATH=.*|TLS_CERT_PATH=|' "${ENV_FILE}"
    sed -i 's|^TLS_KEY_PATH=.*|TLS_KEY_PATH=|' "${ENV_FILE}"
    grep -q '^TLS_CERT_PATH=' "${ENV_FILE}" || echo "TLS_CERT_PATH=" >> "${ENV_FILE}"
    grep -q '^TLS_KEY_PATH=' "${ENV_FILE}" || echo "TLS_KEY_PATH=" >> "${ENV_FILE}"
  else
    info "Preserving existing 0.0.0.0:3001 binding (no nginx detected)"
    echo "BIND_ADDRESS=0.0.0.0" >> "${ENV_FILE}"
  fi
fi

# ─── TRUST_PROXY migration ────────────────────────────────────────────────────
# The backend used to trust one proxy hop unconditionally, which let anyone
# spoof X-Forwarded-For past the rate limiter and the IP allowlist. It now
# trusts nothing unless TRUST_PROXY says otherwise — so nginx-fronted installs
# have to opt in during this upgrade, or every client would resolve to
# 127.0.0.1 and the allowlist would lock the operator out of their own host.
if [[ -f "${ENV_FILE}" ]] && ! grep -q '^TRUST_PROXY=' "${ENV_FILE}"; then
  if [[ -e /etc/nginx/sites-enabled/virtpilot ]]; then
    info "nginx front detected - setting TRUST_PROXY=1 so client IPs survive the proxy hop"
    echo "TRUST_PROXY=1" >> "${ENV_FILE}"
  else
    info "No nginx front detected - setting TRUST_PROXY=0 (client IPs read straight off the socket)"
    echo "TRUST_PROXY=0" >> "${ENV_FILE}"
  fi
fi

# ─── Node.js ──────────────────────────────────────────────────────────────────
# Installs from before 2.18.0 have Node.js 20, which has had no security fixes since April 2026.
# VirtPilot runs on both, so a host that can't get the new one stays on the old, and says so.
NODE_MAJOR=24
NODE_LIST=/etc/apt/sources.list.d/nodesource.list
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

get_node() {
  local waited=0 said key=/etc/apt/keyrings/nodesource.gpg
  mkdir -p /etc/apt/keyrings
  # Beside the one in use, which would be left empty if this fails.
  if ! curl -fsSL --max-time 60 https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o "${key}.new"; then
    rm -f "${key}.new"
    return 1
  fi
  mv -f "${key}.new" "${key}"
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > "${NODE_LIST}"
  # Of this list alone, so that trouble with another one doesn't keep the old Node.js here.
  until said="$(LC_ALL=C apt-get -o Dir::Etc::sourcelist="${NODE_LIST}" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 update -qq 2>&1)"; do
    if [[ "${said}" != *"Could not get lock"* || "${waited}" -ge 600 ]]; then
      echo "${said}" >&2
      return 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
  # needrestart would restart VirtPilot in the middle of its own upgrade, with the new Node.js and
  # modules built for the old one.
  NEEDRESTART_SUSPEND=1 apt_install nodejs || return 1
  (( $(node_major) >= NODE_MAJOR ))
}

if (( $(node_major) < 22 )); then
  NODE_WAS="$(node --version 2>/dev/null || echo none)"
  LIST_WAS="$(cat "${NODE_LIST}" 2>/dev/null || true)"
  info "Moving from Node.js ${NODE_WAS} to ${NODE_MAJOR}, as ${NODE_WAS%%.*} gets no security fixes any more..."
  if get_node; then
    log "Node.js $(node --version) installed"
  else
    if [[ -n "${LIST_WAS}" ]]; then echo "${LIST_WAS}" > "${NODE_LIST}"; else rm -f "${NODE_LIST}"; fi
    warn "Could not install Node.js ${NODE_MAJOR}, so VirtPilot stays on ${NODE_WAS} for now. Its next upgrade tries again."
  fi
fi

# ─── Dependencies and build ───────────────────────────────────────────────────
# As the service user, so what npm installs belongs to the one who runs it.
SERVICE_USER="${SERVICE_USER:-virtpilot}"
info "Installing npm dependencies and building VirtPilot (as ${SERVICE_USER})..."
bash scripts/build.sh "${SERVICE_USER}" 2>&1
# Re-fix ownership in case anything was created as root.
# The repository too, as it reads from that where its upgrades come from.
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}/node_modules" "${INSTALL_DIR}/packages" "${INSTALL_DIR}/.git" 2>/dev/null || true
log "Build complete"

# ─── Heal systemd unit (idempotent) ──────────────────────────────────────────
# Pre-v1.21.8 installs shipped with NoNewPrivileges=true in the unit file, but
# the in-app self-upgrade and apt-upgrade flows both rely on `sudo systemd-run`
# / `sudo apt-get`, which the kernel's no_new_privs bit blocks regardless of
# the NOPASSWD sudoers rules. Strip the line if present so the next in-app
# upgrade actually works. daemon-reload picks up the change before the
# restart below.
UNIT_FILE="/etc/systemd/system/virtpilot.service"
UNIT_CHANGED=false
if [[ -f "${UNIT_FILE}" ]] && grep -q '^NoNewPrivileges=' "${UNIT_FILE}"; then
  info "Removing NoNewPrivileges= from ${UNIT_FILE} (broke sudo-based upgrade flow)"
  sed -i '/^NoNewPrivileges=/d' "${UNIT_FILE}"
  UNIT_CHANGED=true
fi
# Pre-v1.21.10 installs pinned CapabilityBoundingSet to {CAP_NET_ADMIN,
# CAP_NET_RAW}. That bounding set strips CAP_SETUID/CAP_SETGID/CAP_AUDIT_WRITE
# from setuid sudo when it execs, so every sudo invocation (including the new
# libvirt-qemu path used by backups) fails with "unable to change to root gid".
if [[ -f "${UNIT_FILE}" ]] && grep -q '^CapabilityBoundingSet=' "${UNIT_FILE}"; then
  info "Removing CapabilityBoundingSet= from ${UNIT_FILE} (broke sudo)"
  sed -i '/^CapabilityBoundingSet=/d' "${UNIT_FILE}"
  UNIT_CHANGED=true
fi
# Pre-v1.21.11 installs had RestrictSUIDSGID=true. Per systemd.exec(5) that
# directive "implies NoNewPrivileges=yes, ignoring the value of [the explicit
# NoNewPrivileges] setting" — so the v1.21.8 fix that removed the explicit
# NoNewPrivileges=true line was a no-op: the kernel no_new_privs bit was
# still being set by RestrictSUIDSGID, which is why sudo continued to fail
# with "unable to change to root gid" even after CapabilityBoundingSet was
# also dropped in v1.21.10. Strip it.
if [[ -f "${UNIT_FILE}" ]] && grep -q '^RestrictSUIDSGID=' "${UNIT_FILE}"; then
  info "Removing RestrictSUIDSGID= from ${UNIT_FILE} (silently implied NoNewPrivileges)"
  sed -i '/^RestrictSUIDSGID=/d' "${UNIT_FILE}"
  UNIT_CHANGED=true
fi
# 2.18.0 brought VirtPilot 64 threads for files that don't answer, and glibc gives each a store of
# memory of its own, which keeps what it has been given: 16 MB for every password that was checked in
# it, a gigabyte after some 64 sign-ins. Since 2.18.5 they share two (see the unit in install.sh).
if [[ -f "${UNIT_FILE}" ]] && ! grep -q 'MALLOC_ARENA_MAX' "${UNIT_FILE}"; then
  info "Limiting the memory that VirtPilot holds on to"
  sed -i '/^\[Service\]/a Environment=MALLOC_ARENA_MAX=2' "${UNIT_FILE}"
  UNIT_CHANGED=true
fi
if [[ "${UNIT_CHANGED}" == true ]]; then
  systemctl daemon-reload
  log "Unit file healed"
fi

# ─── Heal sudoers rules (idempotent) ─────────────────────────────────────────
# Pre-v1.21.9 sudoers had no rule for qemu-img, so backup of any VM that had
# ever been running failed with EACCES (libvirt's dynamic_ownership had
# chowned the disk to libvirt-qemu mode 0600). Add the missing rule if absent.
SUDOERS_FILE="/etc/sudoers.d/virtpilot"
# change_sudoers <rule to add> [sed script for the others]   On a copy, which takes its place once
# visudo has read it: with a mistake in the file sudo refuses VirtPilot everything.
change_sudoers() {
  local copy
  # sudo passes over a name with a dot in it.
  copy="$(mktemp /etc/sudoers.d/.virtpilot.XXXXXX)"
  # An editor may have left the last line without its end.
  { awk 1 "${SUDOERS_FILE}" | sed "${2:-}"; echo "$1"; } > "${copy}"
  chmod 0440 "${copy}"
  if visudo -cf "${copy}" >/dev/null; then
    mv -f "${copy}" "${SUDOERS_FILE}"
    log "Sudoers rules updated"
  else
    rm -f "${copy}"
    warn "${SUDOERS_FILE} was left as it is, because of the mistake in it above. It needs this line: $1"
  fi
}
if [[ -f "${SUDOERS_FILE}" ]] && ! grep -q 'libvirt-qemu.*qemu-img' "${SUDOERS_FILE}"; then
  info "Adding qemu-img sudoers rule (backups of running VMs)"
  change_sudoers "${SERVICE_USER} ALL=(libvirt-qemu) NOPASSWD: /usr/bin/qemu-img"
fi
# 2.18.0: the host's packages are upgraded in a unit of their own, which keeps its name after a
# failure until it is reset. The rule for apt-get goes: see the initramfs above for what it did.
if [[ -f "${SUDOERS_FILE}" ]] && ! grep -q 'reset-failed virtpilot-apt.service' "${SUDOERS_FILE}"; then
  change_sudoers "${SERVICE_USER} ALL=(root) NOPASSWD: /bin/systemctl reset-failed virtpilot-apt.service, /usr/bin/systemctl reset-failed virtpilot-apt.service" \
    '/NOPASSWD: \/usr\/bin\/apt-get -y upgrade$/d'
fi

# Every running VM takes 1024 of what fs.aio-max-nr allows the whole host, and Linux sets that to
# 65536: with 64 VMs up, no other one starts. Raised unless it is higher already, in a file that is
# read before all others, so that whatever those say counts again from the host's next restart on.
raise_aio_limit() {
  local now enough=1048576
  now="$(cat /proc/sys/fs/aio-max-nr 2>/dev/null || echo "${enough}")"
  # It can have 20 digits, which is more than bash counts to.
  if (( ${#now} > 7 )) || (( now >= enough )); then return 0; fi
  mkdir -p /etc/sysctl.d
  cat > /etc/sysctl.d/00-virtpilot.conf << EOF
# Written by VirtPilot. Every running VM takes 1024 of these, and Linux allows 65536 on the whole
# host unless something sets it. Any other file that does counts for more than this one.
fs.aio-max-nr = ${enough}
EOF
  # Running VMs don't notice. In a container it is the host's to set.
  if { echo "${enough}" > /proc/sys/fs/aio-max-nr; } 2>/dev/null; then
    log "More than $((now / 1024)) VMs can run at the same time now (fs.aio-max-nr)"
  else
    warn "fs.aio-max-nr could not be raised from ${now}. With $((now / 1024)) VMs running, no other one will start."
  fi
}

# The libvirt hook that puts a VM's firewall in place as it starts. It needs to know where the rules
# are, which is the one thing it reads from .env, and it reads it rather than running it.
install_firewall_hook() {
  local env="${INSTALL_DIR}/packages/backend/.env" dir root tmp
  # Either may be missing, which is no reason to stop.
  dir="$(sed -n '/^CLOUD_INIT_DIR=/{s///p;q}' "${env}" 2>/dev/null || true)"
  root="$(sed -n '/^STORAGE_ROOT=/{s///p;q}' "${env}" 2>/dev/null || true)"
  dir="${dir:-${root:-/var/lib/virtpilot}/cloud-init}"
  [[ "${dir}" =~ ^/[A-Za-z0-9._/-]+$ ]] || { warn "CLOUD_INIT_DIR is not a plain path, so the firewall hook was not installed"; return 0; }
  install -d -m 0755 /etc/libvirt/hooks/qemu.d
  tmp="$(mktemp /etc/libvirt/hooks/qemu.d/.virtpilot-firewall.XXXXXX)"
  sed "s|@CLOUD_INIT_DIR@|${dir}|" "${INSTALL_DIR}/scripts/virtpilot-firewall-hook.sh" > "${tmp}"
  chown root:root "${tmp}"
  chmod 0755 "${tmp}"
  mv -f "${tmp}" /etc/libvirt/hooks/qemu.d/virtpilot-firewall
}

# ─── Passthrough helper ──────────────────────────────────────────────────────
# "Keep for VMs" and SR-IOV virtual functions write to /sys, which the
# service's own sandbox makes read-only; the backend runs this root-owned
# helper through systemd-run instead, and the boot unit re-applies its
# settings before libvirt autostarts any VM.
install -m 0755 -o root -g root "${INSTALL_DIR}/scripts/virtpilot-passthrough.sh" /usr/local/sbin/virtpilot-passthrough
install -m 0644 -o root -g root "${INSTALL_DIR}/scripts/virtpilot-passthrough.service" /etc/systemd/system/virtpilot-passthrough.service
systemctl daemon-reload
systemctl enable --quiet virtpilot-passthrough.service
# Puts a VM's firewall in place as it starts, ahead of the backend at boot. libvirt only looks for
# hooks when it starts, and restarting it isn't worth the risk to a running host for this: it takes
# effect from the next restart of libvirt or the host, which is when it matters. Until then the
# backend covers a VM within seconds of it starting.
install_firewall_hook
# vfio-pci binds nothing unless asked, but the service can't see /lib/modules
# (ProtectKernelModules), so it can only tell a loaded module from a missing one.
echo vfio-pci > /etc/modules-load.d/virtpilot.conf
modprobe vfio-pci 2>/dev/null || true
log "Passthrough helper up to date"
raise_aio_limit

# ─── Heal update.sh ownership (idempotent) ───────────────────────────────────
# Installs made before this release left update.sh owned by ${SERVICE_USER},
# which meant the service user could rewrite the very script that next runs as
# root. install.sh now roots it; do the same for existing installs. The
# recursive chown above only covers node_modules/ and packages/, so this sticks.
chown root:root "${INSTALL_DIR}/update.sh" 2>/dev/null || true
chmod 0755 "${INSTALL_DIR}/update.sh" 2>/dev/null || true

# ─── Restart service ──────────────────────────────────────────────────────────
# The dashboard's window goes by these words.
info "Restarting service..."
trap - EXIT
# Written first, as the new version looks for it when it starts.
echo "${SOURCE_VERSION}" > "${FINISHED_FILE}"
if systemctl restart virtpilot && sleep 2 && systemctl is-active --quiet virtpilot; then
  log "VirtPilot restarted successfully"
else
  rm -f "${FINISHED_FILE}"
  warn "Service may not have started cleanly. Check: journalctl -u virtpilot -n 30"
  exit 1
fi

echo ""
echo -e "${BOLD}${GREEN}  Update complete.${NC}"
echo ""
