#!/usr/bin/env bash
set -euo pipefail

# A stricter one, which hardened hosts give root, would keep what is written here from those who need it, apt for one.
umask 022

# apt and needrestart must never stop to ask: the installer usually runs from
# `curl | sudo bash`, and on Ubuntu 24.04 needrestart's restart dialog would
# otherwise sit waiting on a terminal nobody is looking at.
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a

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
# apt does nothing at all until an upgrade that was cut short, by a power cut for one, has been finished.
finish_packages() {
  apt-get -qq -o DPkg::Lock::Timeout=600 check && return
  warn "An earlier package upgrade was cut short on this host. Finishing that first..."
  local keep=(-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
  dpkg --force-confdef --force-confold --configure -a || true
  apt-get -o DPkg::Lock::Timeout=600 "${keep[@]}" -y -qq --fix-broken install || true
}
# The package lists have a lock of their own, which apt can't be told to wait for.
apt_update() {
  local said waited=0
  until said="$(LC_ALL=C apt-get update -qq 2>&1)"; do
    if [[ "${said}" != *"Could not get lock"* || "${waited}" -ge 600 ]]; then
      echo "${said}" >&2
      return 1
    fi
    [[ "${waited}" -gt 0 ]] || info "Another program is using apt. Waiting for it to finish..."
    sleep 5
    waited=$((waited + 5))
  done
  [[ -z "${said}" ]] || echo "${said}" >&2
}

# ─── Banner ───────────────────────────────────────────────────────────────────
echo -e "${BOLD}${CYAN}"
cat << 'BANNER'
  __   _      _   ___  _  _     _
  \ \ / /_ __| |_| _ \(_)| |___| |_
   \ V /| |  _|  _|  _/ | | / _ \  _|
    \_/ |_|\__|\__|_| |_|_|_\___/\__|

BANNER
echo -e "${NC}${BOLD}  VirtPilot - KVM Virtual Machine Manager${NC}"
echo -e "  Installer for Ubuntu 24\n"

# ─── Pre-flight checks ────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  die "Run this installer as root: sudo bash install.sh"
fi

# Architecture must be amd64/x86_64
ARCH="$(uname -m)"
if [[ "${ARCH}" != "x86_64" ]]; then
  die "Unsupported architecture: ${ARCH}. VirtPilot supports amd64 (x86_64) only."
fi

# OS must be Ubuntu 24.04
if [[ ! -r /etc/os-release ]]; then
  die "/etc/os-release not found - cannot verify OS. VirtPilot supports Ubuntu 24.04 only."
fi
# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != "ubuntu" ]] || [[ "${VERSION_ID:-}" != "24.04" ]]; then
  die "Unsupported OS: ${PRETTY_NAME:-unknown}. VirtPilot supports Ubuntu 24.04 only."
fi

# Absolute path to the directory containing this script (the project root)
INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STANDARD_DIR="/usr/local/virtpilot"
SERVICE_USER="virtpilot"

# Public port the dashboard is reachable on. Backend port is the internal one
# Node binds to (used only when nginx is fronting; the no-nginx flow keeps the
# backend on PUBLIC_PORT directly). Declared up here so the .env template can
# reference them in comments before the nginx flow runs.
PUBLIC_PORT=3001
BACKEND_PORT=3002

info "Project root: ${INSTALL_DIR}"

# Looked at before anything on this host is changed: without its port nginx doesn't start, and with it goes every
# website that it serves. The backend listens on 127.0.0.1 alone, and only there can another program be in its way.
for port in "${PUBLIC_PORT}" "${BACKEND_PORT}"; do
  where='.'
  [[ "${port}" == "${PUBLIC_PORT}" ]] || where='^(127[.]0[.]0[.]1|0[.]0[.]0[.]0|[*])(%.*)?:'
  for pid in $(ss -ltnpH "sport = :${port}" 2>/dev/null | awk -v where="${where}" '$4 ~ where' | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u); do
    # One that has ended since, as nginx's workers do after a reload, is in nobody's way.
    read -r unit program < <(ps -o unit=,comm= -p "${pid}" 2>/dev/null) || continue
    case "${unit}" in
      virtpilot.service) continue ;;
      nginx.service) [[ ! -e /etc/nginx/sites-available/virtpilot ]] || continue ;;
    esac
    die "Port ${port} is in use by ${program}, and VirtPilot needs it. Stop that or give it another port, then run this again."
  done
done

# Self-upgrade requires a git clone (update.sh runs `git pull`)
if [[ ! -d "${INSTALL_DIR}/.git" ]]; then
  die "VirtPilot must be installed from a git clone (no .git directory at ${INSTALL_DIR}). Use bootstrap.sh or run: git clone https://github.com/ptmplop/virtPilot.git ${STANDARD_DIR} && cd ${STANDARD_DIR} && sudo bash install.sh"
fi

# We chown the install dir to the virtpilot user later; persist a safe.directory
# entry so subsequent root-run git operations (re-running install.sh, future
# bootstrap.sh runs) don't get blocked by "dubious ownership". The same entry as
# bootstrap.sh's, and once however often this runs.
git config --system --fixed-value --replace-all safe.directory "${INSTALL_DIR}" "${INSTALL_DIR}" 2>/dev/null || true
# What an installer before 2.18.4 left where it stopped halfway. With a strict umask, files for root alone: without the
# first nobody else can use git, apt goes no further at the second, and the dashboard sees no Node.js updates without
# the third. Without IPv6, an nginx that can't be set up because of the site it comes with, which then ends every
# apt-get install. Only that site goes: one that somebody has changed is a website.
chmod -f a+r /etc/gitconfig /etc/apt/keyrings/nodesource.gpg /etc/apt/sources.list.d/nodesource.list || true
if [[ ! -e /proc/net/if_inet6 && -L /etc/nginx/sites-enabled/default ]] && ! nginx -t >/dev/null 2>&1 &&
  [[ "$(dpkg --verify nginx-common 2>/dev/null)" != *sites-available/default* ]]; then
  rm -f /etc/nginx/sites-enabled/default
fi
# An nginx that runs can have a fault in its files that nobody has noticed. VirtPilot's own site is written anew below.
if command -v nginx >/dev/null 2>&1 && ! nginx_says="$(nginx -t 2>&1)" && [[ "${nginx_says}" != *virtpilot* ]]; then
  echo "${nginx_says}"
  die "nginx does not take its own configuration, as it says above, and VirtPilot needs it to. Put that right, then run this again."
fi

if [[ "${INSTALL_DIR}" != "${STANDARD_DIR}" ]]; then
  warn "Installing outside the standard path ${STANDARD_DIR} - fine for development, but the bootstrap installer expects ${STANDARD_DIR}."
fi

# ─── APT dependencies ─────────────────────────────────────────────────────────
info "Updating package lists..."
apt_update
finish_packages

info "Installing system dependencies..."
apt_install \
  qemu-kvm \
  libvirt-daemon-system \
  libvirt-clients \
  virtinst \
  ovmf \
  swtpm \
  swtpm-tools \
  genisoimage \
  bridge-utils \
  iptables \
  nftables \
  conntrack \
  curl \
  openssl \
  ca-certificates \
  gnupg \
  build-essential \
  pciutils \
  python3
# Before taking a static pool's address, VirtPilot asks who answers for it. The two arping packages
# conflict, so one an administrator chose stays. The pool works without it, so nothing fails here.
command -v arping >/dev/null 2>&1 || apt_install iputils-arping || warn "Could not install iputils-arping: static pools can't check an address is free before taking it"

# ─── Node.js 24 ───────────────────────────────────────────────────────────────
# Which gets security fixes until April 2028. 22 or a newer one that is here already will do.
NODE_MAJOR=24

if (( $(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0) >= 22 )); then
  log "Node.js $(node --version) already installed"
else
  info "Installing Node.js ${NODE_MAJOR} via NodeSource..."
  mkdir -p /etc/apt/keyrings
  # Beside one that is there already, which would be left empty if this fails.
  curl -fsSL "https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key" \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg.new
  mv -f /etc/apt/keyrings/nodesource.gpg.new /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt_update
  # On a host that has VirtPilot, needrestart would restart it here, with modules built for the old one.
  NEEDRESTART_SUSPEND=1 apt_install nodejs
  log "Node.js $(node --version) installed"
fi

# ─── Service user ─────────────────────────────────────────────────────────────
# Run the backend as a dedicated unprivileged user. libvirt access is granted
# via `libvirt` group membership; the user has no shell and no home directory
# of its own beyond the install dir.
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  info "Creating ${SERVICE_USER} system user..."
  useradd --system --shell /usr/sbin/nologin --home-dir "${INSTALL_DIR}" --comment "VirtPilot service" "${SERVICE_USER}"
  log "Created ${SERVICE_USER}"
fi
usermod -aG libvirt "${SERVICE_USER}" || true
usermod -aG kvm "${SERVICE_USER}" || true

# ─── libvirtd ─────────────────────────────────────────────────────────────────
systemctl enable --quiet libvirtd
systemctl start libvirtd
log "libvirtd running"

# ─── Build ────────────────────────────────────────────────────────────────────
info "Installing npm dependencies and building VirtPilot (this may take a minute or two)..."
cd "$INSTALL_DIR"
bash scripts/build.sh 2>&1
log "Build complete"

# ─── Storage directories ──────────────────────────────────────────────────────
info "Creating storage directories at /var/lib/virtpilot..."
mkdir -p \
  /var/lib/virtpilot/templates \
  /var/lib/virtpilot/isos \
  /var/lib/virtpilot/vms \
  /var/lib/virtpilot/cloud-init \
  /var/lib/virtpilot/backups
chown -R "${SERVICE_USER}:${SERVICE_USER}" /var/lib/virtpilot
chmod 750 /var/lib/virtpilot

# QEMU runs as libvirt-qemu (uid 64055 on Ubuntu). For it to open VM disks at
# /var/lib/virtpilot/vms/<name>/disk.qcow2 it must be able to traverse the
# 750-mode storage tree owned by ${SERVICE_USER}. Adding libvirt-qemu to the
# ${SERVICE_USER} group grants the group r-x bit (traverse); libvirt's
# dynamic_ownership still chowns the disk file itself before starting the VM.
# Without this, a clean install fails the first VM start with:
#   "Cannot access storage file ... (as uid:64055, gid:994): Permission denied"
# libvirtd caches supplementary groups at startup, so it must be restarted for
# the new membership to take effect on subsequently-forked qemu processes.
if id -u libvirt-qemu >/dev/null 2>&1; then
  usermod -aG "${SERVICE_USER}" libvirt-qemu
  systemctl restart libvirtd
fi
log "Storage ready"

# Ownership of the install dir — the service needs to write update logs and
# the dashboard self-upgrade needs to git-pull and npm-ci.
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"

# update.sh runs as root (systemd-run, from the dashboard upgrade flow), so the
# service user must not be able to edit it — otherwise "run this script as
# root" is just a root shell for anyone who compromises the backend. Ownership
# survives self-upgrade: update.sh's post-npm chown only covers node_modules/
# and packages/, and git rewrites this file as root when it changes.
chown root:root "${INSTALL_DIR}/update.sh"
chmod 0755 "${INSTALL_DIR}/update.sh"

# ─── TLS self-signed certificate ──────────────────────────────────────────────
TLS_DIR="/var/lib/virtpilot/tls"
mkdir -p "${TLS_DIR}"
chmod 700 "${TLS_DIR}"

if [[ ! -f "${TLS_DIR}/cert.pem" || ! -f "${TLS_DIR}/key.pem" ]]; then
  HOST_NAME="$(hostname -f 2>/dev/null || hostname)"
  PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  PRIMARY_IP="${PRIMARY_IP:-127.0.0.1}"
  # CN must be a real hostname — `CN=test` (the previous default in some
  # environments) makes browser warnings even less informative than they
  # already are. If hostname is empty, fall back to the primary IP.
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
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${TLS_DIR}"
  log "TLS certificate generated at ${TLS_DIR}/"
else
  log "TLS certificate already present - leaving in place"
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${TLS_DIR}"
fi

# ─── Existing configuration ───────────────────────────────────────────────────
# Re-running install.sh on a live host is a documented path (bootstrap.sh execs
# it on every run) and /var/lib/virtpilot survives, so whatever is already in
# .env has to survive too. Minting a fresh ENCRYPTION_KEY would orphan every
# `enc:v1:` blob on disk, a fresh JWT_SECRET would log everyone out, and
# rewriting the file wholesale would silently discard the operator's
# DEFAULT_BRIDGE / ALLOWED_ORIGINS / BACKUP_ROOT edits.
ENV_FILE="${INSTALL_DIR}/packages/backend/.env"

# Read one KEY=value back without sourcing the file — a stray backtick or
# $(...) in an operator-edited value must not execute in this shell.
env_get() {
  [[ -f "${ENV_FILE}" ]] || return 0
  sed -n "s/^$1=//p" "${ENV_FILE}" | tail -n 1
}

# Set KEY, replacing any existing line. Deleting-then-appending avoids having
# to escape the value for sed's replacement syntax (hashes contain `$`).
env_set() {
  local key="$1" value="${2-}"
  sed -i "/^${key}=/d" "${ENV_FILE}"
  printf '%s=%s\n' "${key}" "${value}" >> "${ENV_FILE}"
}

# Append KEY only when it is absent — never clobbers an operator's value.
env_default() {
  grep -q "^$1=" "${ENV_FILE}" || printf '%s=%s\n' "$1" "${2-}" >> "${ENV_FILE}"
}

EXISTING_ENV=false
AUTH_PASSWORD_HASH=""
JWT_SECRET=""
ENCRYPTION_KEY=""
if [[ -f "${ENV_FILE}" ]]; then
  EXISTING_ENV=true
  AUTH_PASSWORD_HASH="$(env_get AUTH_PASSWORD_HASH)"
  JWT_SECRET="$(env_get JWT_SECRET)"
  ENCRYPTION_KEY="$(env_get ENCRYPTION_KEY)"
  log "Existing configuration found at ${ENV_FILE} - reusing its secrets"
fi

# ─── Password setup ───────────────────────────────────────────────────────────
# Allow non-interactive installs via env var: VP_PASSWORD=secret sudo -E bash install.sh
if [[ -n "${AUTH_PASSWORD_HASH}" && -z "${VP_PASSWORD:-}" && "${VP_RESET_PASSWORD:-0}" != "1" ]]; then
  log "Keeping the existing login password (VP_RESET_PASSWORD=1 to change it)"
elif [[ -n "${VP_PASSWORD:-}" ]]; then
  if [[ ${#VP_PASSWORD} -lt 8 ]]; then
    die "VP_PASSWORD must be at least 8 characters."
  fi
  log "Using VP_PASSWORD from environment"
else
  if [[ ! -r /dev/tty ]]; then
    die "No TTY available for password prompt. Either run install.sh from an interactive shell, or pass VP_PASSWORD=... in the environment."
  fi
  echo ""
  echo -e "${BOLD}Set a login password for the VirtPilot web UI:${NC}"
  while true; do
    read -rsp "  Password : " VP_PASSWORD < /dev/tty; echo
    if [[ ${#VP_PASSWORD} -lt 8 ]]; then
      warn "Password must be at least 8 characters. Try again."
      continue
    fi
    read -rsp "  Confirm  : " VP_PASSWORD2 < /dev/tty; echo
    if [[ "$VP_PASSWORD" == "$VP_PASSWORD2" ]]; then
      break
    fi
    warn "Passwords do not match. Try again."
  done
  echo ""
fi

# Hash the password so the .env never contains plaintext credentials. We use
# the same scrypt format the backend's password.ts module uses (parsed back at
# runtime). Doing the hashing here means the plaintext lives only in this
# script's memory — never on disk.
if [[ -n "${VP_PASSWORD:-}" ]]; then
  info "Hashing login password..."
  # shellcheck disable=SC2016  # single quotes are deliberate: the ${...} below
  # are JavaScript template literals, and the password is passed via VP_PWD in
  # the environment precisely so the shell never interpolates it.
  AUTH_PASSWORD_HASH="$(VP_PWD="${VP_PASSWORD}" node -e '
const { scryptSync, randomBytes } = require("crypto");
const pwd = process.env.VP_PWD;
const salt = randomBytes(16);
const N = 16384, r = 8, p = 1;
const derived = scryptSync(pwd, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
process.stdout.write(`scrypt$N=${N},r=${r},p=${p}$${salt.toString("hex")}$${derived.toString("hex")}`);
')"
  unset VP_PASSWORD VP_PASSWORD2
fi

# ─── JWT and at-rest encryption secrets ──────────────────────────────────────
# Generate only what is actually missing — see the ENV_FILE note above.
[[ -n "${JWT_SECRET}" ]]     || JWT_SECRET=$(openssl rand -hex 32)
[[ -n "${ENCRYPTION_KEY}" ]] || ENCRYPTION_KEY=$(openssl rand -hex 32)

# ─── Write .env ───────────────────────────────────────────────────────────────
info "Writing configuration..."
if [[ "${EXISTING_ENV}" == true ]]; then
  # Fill in keys the operator's file predates, refresh the ones we own, and
  # leave everything else exactly as found.
  env_default PORT 3001
  env_default NODE_ENV production
  env_default BIND_ADDRESS 127.0.0.1
  env_default STORAGE_ROOT /var/lib/virtpilot
  env_default TEMPLATES_DIR /var/lib/virtpilot/templates
  env_default ISOS_DIR /var/lib/virtpilot/isos
  env_default VMS_DIR /var/lib/virtpilot/vms
  env_default CLOUD_INIT_DIR /var/lib/virtpilot/cloud-init
  env_default DEFAULT_BRIDGE br0
  env_default LIBVIRT_URI qemu:///system
  env_default ALLOWED_ORIGINS ""
  # Proxy headers stay untrusted until the nginx flow below opts in.
  env_default TRUST_PROXY 0
  # The repo may have moved since the last run, so this one is always rewritten.
  env_set VIRTPILOT_REPO_DIR "${INSTALL_DIR}"
  env_set AUTH_PASSWORD_HASH "${AUTH_PASSWORD_HASH}"
  env_set JWT_SECRET "${JWT_SECRET}"
  env_set ENCRYPTION_KEY "${ENCRYPTION_KEY}"
else
cat > "${ENV_FILE}" << EOF
PORT=3001
NODE_ENV=production
# When nginx fronts the backend (PORT is changed to ${BACKEND_PORT} below in
# that flow), keep the listener on 127.0.0.1 so only nginx can reach it. If
# you opt out of nginx, BIND_ADDRESS is rewritten to 0.0.0.0 so the dashboard
# stays reachable on :${PUBLIC_PORT}.
BIND_ADDRESS=127.0.0.1

STORAGE_ROOT=/var/lib/virtpilot
TEMPLATES_DIR=/var/lib/virtpilot/templates
ISOS_DIR=/var/lib/virtpilot/isos
VMS_DIR=/var/lib/virtpilot/vms
CLOUD_INIT_DIR=/var/lib/virtpilot/cloud-init
# To store backups on a separate disk or NFS mount, set BACKUP_ROOT:
# BACKUP_ROOT=/mnt/nfs/virtpilot-backups

DEFAULT_BRIDGE=br0
LIBVIRT_URI=qemu:///system

# Repo path - used by the in-dashboard self-upgrade to locate update.sh
VIRTPILOT_REPO_DIR=${INSTALL_DIR}

# Comma-separated list of extra browser origins permitted by CORS. Empty means
# same-origin only (correct when the SPA is served by this backend).
ALLOWED_ORIGINS=

# Number of reverse-proxy hops to trust for X-Forwarded-For. 0 means client IPs
# come straight off the socket - the only safe default, since a trusted header
# on a directly-exposed backend lets anyone spoof their IP past the rate
# limiter and the allowlist. The nginx flow below raises this to 1.
TRUST_PROXY=0

AUTH_PASSWORD_HASH=${AUTH_PASSWORD_HASH}
JWT_SECRET=${JWT_SECRET}
ENCRYPTION_KEY=${ENCRYPTION_KEY}
EOF
fi
chown "${SERVICE_USER}:${SERVICE_USER}" "${ENV_FILE}"
chmod 600 "${ENV_FILE}"
log "Configuration written"

# ─── Reverse proxy (nginx) ────────────────────────────────────────────────────
# nginx fronts the dashboard on the public port (3001 by default — same as
# before) using the self-signed cert we just generated. The Node backend stays
# bound to 127.0.0.1 on an internal port (3002) and never touches the public
# network. Same URL the operator already uses (https://host:3001), with all
# the usual benefits of having a real reverse proxy in the request path.
#
# Ports 80 and 443 are intentionally left alone.

info "Installing nginx..."
# Its package comes with a site that shows a welcome page on port 80, which nobody asked for, and which keeps it
# from being set up where there is no IPv6. So that is off before nginx first starts. One that was there before this
# can be somebody's website, and stays.
default_site=/etc/nginx/sites-enabled/default
[[ ! -e "${default_site}" && ! -L "${default_site}" ]] || default_site=""
command -v nginx >/dev/null 2>&1 || apt_install nginx-common
if [[ -n "${default_site}" && -L "${default_site}" ]]; then
  rm -f "${default_site}"
  log 'Disabled nginx default vhost on :80'
fi
apt_install nginx

# nginx (running as www-data) needs to read the private key.
chgrp www-data "${TLS_DIR}/key.pem"
chmod 640 "${TLS_DIR}/key.pem"

info "Writing VirtPilot nginx site..."
# On a host without IPv6 (ipv6.disable=1) nginx doesn't start if it is told to listen on it.
LISTEN_V6=""
[[ ! -e /proc/net/if_inet6 ]] || LISTEN_V6="listen [::]:${PUBLIC_PORT} ssl http2;"
# nginx.org's own package has neither folder, and reads conf.d alone.
mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
if ! grep -qsF sites-enabled /etc/nginx/nginx.conf; then
  echo 'include /etc/nginx/sites-enabled/virtpilot*;' > /etc/nginx/conf.d/virtpilot.conf
fi
# If nginx won't have the new one, what was there before goes back, as it may be serving somebody's websites.
site_before=""
[[ ! -e /etc/nginx/sites-enabled/virtpilot ]] || site_before="$(cat /etc/nginx/sites-available/virtpilot 2>/dev/null || true)"
put_site_back() {
  if [[ -n "${site_before}" ]]; then
    printf '%s\n' "${site_before}" > /etc/nginx/sites-available/virtpilot
  else
    rm -f /etc/nginx/sites-enabled/virtpilot
  fi
}
cat > /etc/nginx/sites-available/virtpilot << NGINXSITE
# VirtPilot - managed by install.sh
# Public TLS termination on ${PUBLIC_PORT}; backend on 127.0.0.1:${BACKEND_PORT}.

server {
    listen ${PUBLIC_PORT} ssl http2;
    ${LISTEN_V6}
    server_name _;

    ssl_certificate ${TLS_DIR}/cert.pem;
    ssl_certificate_key ${TLS_DIR}/key.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_session_cache shared:VirtPilotSSL:10m;
    ssl_session_tickets off;

    # ISO and template uploads can be 50-100 GB.
    client_max_body_size 100G;

    # Don't buffer - required for streaming SSE (system upgrade output) and
    # chunked uploads/downloads. The dashboard has no traffic profile that
    # benefits from nginx buffering.
    proxy_buffering off;
    proxy_request_buffering off;

    # Console / SSH / VNC sessions can sit idle for a long time.
    proxy_read_timeout 1d;
    proxy_send_timeout 1d;

    # WebSocket endpoints - need the Upgrade/Connection dance.
    location /ws/ {
        proxy_pass http://127.0.0.1:${BACKEND_PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        # \$http_host preserves the port (\$host strips it), so the backend's
        # CORS same-origin check sees the real Host the browser sent.
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:${BACKEND_PORT};
        proxy_http_version 1.1;
        # \$http_host preserves the port (\$host strips it), so the backend's
        # CORS same-origin check sees the real Host the browser sent.
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
NGINXSITE
ln -sf /etc/nginx/sites-available/virtpilot /etc/nginx/sites-enabled/virtpilot

if ! nginx -t >/dev/null 2>&1; then
  nginx -t || true
  put_site_back
  die "nginx does not take its configuration with VirtPilot's site in it, as it says above. That site is as it was before this."
fi

systemctl enable --quiet nginx
if ! systemctl restart nginx; then
  put_site_back
  systemctl restart nginx || true
  die "nginx did not start with VirtPilot's site, so that is as it was before this. What it said: journalctl -u nginx"
fi
log "nginx listening on :${PUBLIC_PORT} with the self-signed cert"

# Move the backend off the public port and disable its own TLS — nginx
# terminates TLS on ${PUBLIC_PORT}, the backend speaks plain HTTP locally.
sed -i "s|^PORT=.*|PORT=${BACKEND_PORT}|" "${ENV_FILE}"

# Force the listener back to loopback, not just default it. update.sh writes
# BIND_ADDRESS=0.0.0.0 for installs with no nginx site, so a migrated install
# that is later upgraded by re-running install.sh would otherwise come up
# serving the whole API in cleartext on every interface while nginx holds the
# TLS port — env_default is a no-op once the key exists, so this must be a set.
PREV_BIND="$(env_get BIND_ADDRESS)"
env_set BIND_ADDRESS 127.0.0.1
if [[ -n "${PREV_BIND}" && "${PREV_BIND}" != "127.0.0.1" && "${PREV_BIND}" != "localhost" ]]; then
  info "BIND_ADDRESS was ${PREV_BIND}; reset to 127.0.0.1 so only nginx (TLS on :${PUBLIC_PORT}) can reach the backend"
fi

sed -i 's|^TLS_CERT_PATH=.*|TLS_CERT_PATH=|' "${ENV_FILE}" || true
sed -i 's|^TLS_KEY_PATH=.*|TLS_KEY_PATH=|' "${ENV_FILE}" || true
grep -q '^TLS_CERT_PATH=' "${ENV_FILE}" || echo "TLS_CERT_PATH=" >> "${ENV_FILE}"
grep -q '^TLS_KEY_PATH=' "${ENV_FILE}" || echo "TLS_KEY_PATH=" >> "${ENV_FILE}"

# Exactly one proxy hop (this nginx) sits in front of the backend, so the last
# X-Forwarded-For entry is the real client. Without this the backend sees
# 127.0.0.1 for every request and the IP allowlist locks the operator out.
env_set TRUST_PROXY 1

# Firewall: allow public access to nginx, deny direct backend.
if command -v ufw >/dev/null 2>&1 && [[ "$(LC_ALL=C LANGUAGE='' ufw status 2>/dev/null)" == *'Status: active'* ]]; then
  ufw allow ${PUBLIC_PORT}/tcp >/dev/null 2>&1 || true
  ufw deny ${BACKEND_PORT}/tcp >/dev/null 2>&1 || true
  log "Opened ${PUBLIC_PORT}, denied ${BACKEND_PORT} in UFW"
fi

# ─── Sudoers rules ────────────────────────────────────────────────────────────
# The service user needs to run a tiny set of privileged commands:
#  - iptables / ip link (firewall + bridge management)
#  - systemd-run (self-upgrade orchestration)
#  - systemctl reset-failed on the two transient upgrade units only
#    (There is none for apt-get: run from the service it is in the service's
#    sandbox, where /lib/modules is empty, and a package that rebuilds the
#    initramfs then leaves a host that doesn't boot. It has a unit of its own.)
#  - qemu-img as libvirt-qemu (backup of running VMs — the disk file is chowned
#    to libvirt-qemu by libvirt's dynamic_ownership and mode 0600, so the
#    unprivileged service user cannot read it directly)
# The upgrades are launched via systemd-run (services/hostUpgrades.ts), never via
# a direct `sudo bash update.sh` — that grant was vestigial and is gone.
# systemd-run stays unrestricted, and it is the one rule that keeps the service
# account effectively root: `--property=ExecStartPre=…` runs anything. Sudoers
# arg matching is positional and literal, so the only real narrowing is to pin
# the exact argv the backend uses — which silently breaks the self-upgrade the
# moment that argv changes in a later release. The fix is a root-owned,
# argument-less /usr/local/sbin/virtpilot-upgrade wrapper the backend calls
# instead; that needs routes/system.ts to change in the same release.
# Everything else stays under the unprivileged account. NOPASSWD because the
# service has no interactive session.
SUDOERS_FILE="/etc/sudoers.d/virtpilot"
info "Writing sudoers rules..."
cat > "${SUDOERS_FILE}" << EOF
${SERVICE_USER} ALL=(root) NOPASSWD: /usr/sbin/iptables, /sbin/iptables, /usr/sbin/ip, /sbin/ip
${SERVICE_USER} ALL=(root) NOPASSWD: /usr/bin/systemd-run
${SERVICE_USER} ALL=(root) NOPASSWD: /bin/systemctl reset-failed virtpilot-update.service, /usr/bin/systemctl reset-failed virtpilot-update.service
${SERVICE_USER} ALL=(root) NOPASSWD: /bin/systemctl reset-failed virtpilot-apt.service, /usr/bin/systemctl reset-failed virtpilot-apt.service
${SERVICE_USER} ALL=(root) NOPASSWD: /usr/bin/journalctl
${SERVICE_USER} ALL=(libvirt-qemu) NOPASSWD: /usr/bin/qemu-img
EOF
chmod 0440 "${SUDOERS_FILE}"
visudo -cf "${SUDOERS_FILE}" >/dev/null
log "Sudoers rules installed"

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
# vfio-pci binds nothing unless asked, but the service can't see /lib/modules
# (ProtectKernelModules), so it can only tell a loaded module from a missing one.
echo vfio-pci > /etc/modules-load.d/virtpilot.conf
modprobe vfio-pci 2>/dev/null || true
log "Passthrough helper installed"
raise_aio_limit

# ─── Firewall hook ────────────────────────────────────────────────────────────
# Puts a VM's firewall in place as it starts, ahead of the backend at boot. Root's, and it reads
# only rule files, never the service's code or .env. Written whole and then moved, so a VM starting
# meanwhile never meets half of it.
install_firewall_hook
# libvirt only looks for hooks when it starts. Running VMs carry on through this.
systemctl restart libvirtd
log "Firewall hook installed"

# ─── Systemd service ──────────────────────────────────────────────────────────
NODE_BIN="$(command -v node)"

info "Installing systemd service..."
cat > /etc/systemd/system/virtpilot.service << EOF
[Unit]
Description=VirtPilot KVM Manager
After=network.target libvirtd.service
Wants=libvirtd.service

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
# libvirt for virsh/qemu. kvm for /dev/kvm device access. systemd-journal so
# the in-app self-upgrade can stream the unit's journal output. iptables/ip
# get CAP_NET_ADMIN as an ambient capability rather than going via sudo.
SupplementaryGroups=libvirt kvm systemd-journal
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW
# CapabilityBoundingSet is deliberately NOT pinned. A bounding set tighter
# than the caps sudo needs (CAP_SETUID, CAP_SETGID, CAP_AUDIT_WRITE) breaks
# every sudo invocation with "unable to change to root gid" + audit plugin
# init failure, including the (libvirt-qemu) qemu-img path used by backups.
# NB: this heredoc is unquoted (it has to expand ${INSTALL_DIR} and friends),
# so never use backticks in these comments - the shell runs them as commands.
# The blast-radius argument is illusory here - the service already has sudo
# rights to systemd-run per /etc/sudoers.d/virtpilot, which is strictly
# more powerful than any cap a hostile exec could gain. The real isolation
# is ProtectSystem=strict + ProtectKernel* + ReadWritePaths below.
WorkingDirectory=${INSTALL_DIR}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/packages/backend/dist/index.js
EnvironmentFile=${INSTALL_DIR}/packages/backend/.env
# glibc gives every thread a store of memory of its own, and keeps what it has been given. VirtPilot
# has 64 for files that don't answer (lib/threadPool.ts), and checking a password takes 16 MB in one
# of them: a gigabyte after some 64 sign-ins. Starting a process takes the longer the more there is,
# and nothing else is served meanwhile (measured, 2.18.0 to 2.18.4). So they share two.
Environment=MALLOC_ARENA_MAX=2
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=virtpilot

# Hardening - limits the blast radius if the backend is ever exploited. We
# deliberately do NOT set NoNewPrivileges here: both upgrades the dashboard
# offers shell out to "sudo systemd-run" (never to apt-get itself, which would
# run in this sandbox and see no /lib/modules), and
# the kernel's no_new_privs bit makes sudo refuse to elevate even with the
# NOPASSWD rules in /etc/sudoers.d/virtpilot. The other hardening below all
# stays in force.
ProtectHome=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
# ProtectSystem=strict + ReadWritePaths is deliberately NOT set. v2.2 added
# operator-registered storage directories (mounted iSCSI/NFS at arbitrary
# paths). ReadWritePaths is a static allowlist - it can't grow at runtime
# from inside the service - and a stale ReadWritePaths silently breaks every
# move/upload/create that targets a freshly registered storage dir. The other
# hardening below (ProtectKernel*, ProtectControlGroups, RestrictNamespaces,
# RestrictRealtime, LockPersonality) still constrains exec-time behaviour;
# the realistic blast-radius difference is small given the service already
# has sudo NOPASSWD on systemd-run per /etc/sudoers.d/virtpilot.
# RestrictSUIDSGID is deliberately omitted. Per systemd.exec(5) it "implies
# NoNewPrivileges=yes, ignoring the value of [the explicit NoNewPrivileges]
# setting" - so leaving it on silently re-enables the kernel no_new_privs bit
# even with NoNewPrivileges= absent, which makes setuid sudo refuse to elevate
# (sudo: unable to change to root gid + audit plugin init failure). The
# self-upgrade flow, apt upgrade flow, and (libvirt-qemu) qemu-img backup path
# all go through sudo, so we cannot keep this on. The protection it offered
# was nominal anyway: it only blocks *creating* setuid files, not *exec'ing*
# them, and the service has no reason to chmod +s anything.
LockPersonality=true
RestrictRealtime=true
RestrictNamespaces=true
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable virtpilot

# ─── Default NAT network (myNet) ──────────────────────────────────────────────
# Seed a NAT network so a fresh install has working VM networking without first
# visiting the dashboard. Only where there has never been one: once the
# dashboard has written networks.json, what it holds is the operator's choice,
# an empty list included.
NETWORKS_JSON="/var/lib/virtpilot/networks.json"

seed_default_network() {
  local dir bridge="vp0" n ignore="" name virsh=(virsh -c qemu:///system)
  dir="$(mktemp -d)" || return 1
  chown "${SERVICE_USER}:" "${dir}"
  for n in {0..99}; do
    bridge="vp${n}"
    [[ -e "/sys/class/net/${bridge}" ]] || break
  done
  # dnsmasq 2.81 and later can tell a clone from its original.
  dnsmasq --test --conf-file=/dev/null --dhcp-ignore-clid >/dev/null 2>&1 && ignore=1
  # Written by the backend's own code, so it is the network the dashboard would
  # make, on a range that nothing this host can reach is using.
  ip -j -4 route show | sudo -u "${SERVICE_USER}" node -e '
    const fs = require("fs");
    const { randomUUID } = require("crypto");
    const [repo, dir, bridge, ignore] = process.argv.slice(1);
    const { natNetworkXml, parseHostRoutes, routeInTheWay } = require(`${repo}/packages/backend/dist/lib/natNetwork.js`);
    // What is behind a router counts too: nobody has been asked whether to cut it off.
    const routes = parseHostRoutes(fs.readFileSync(0, "utf8")).map((route) => ({ ...route, direct: true }));
    const net = ["10.0.1", "10.77.1", "172.30.1", "192.168.177"].find((n) => !routeInTheWay(`${n}.0/24`, routes));
    if (!net) {
      console.error("every range it could use overlaps a network this host is on or has a route to");
      process.exit(1);
    }
    const id = randomUUID();
    const libvirtName = `virtpilot-${id.slice(0, 8)}`;
    const [cidr, gateway] = [`${net}.0/24`, `${net}.1`];
    fs.writeFileSync(`${dir}/name`, libvirtName);
    fs.writeFileSync(`${dir}/cidr`, cidr);
    fs.writeFileSync(`${dir}/net.xml`, natNetworkXml({ libvirtName, bridge, gateway, prefix: 24, start: `${net}.2`, end: `${net}.254`, dns: [], ignoreClientIds: ignore === "1" }));
    fs.writeFileSync(`${dir}/networks.json`, JSON.stringify([{ id, name: "myNet", type: "nat", cidr, gateway, dns: [], bridge, libvirtName, createdAt: new Date().toISOString() }], null, 2));
  ' "${INSTALL_DIR}" "${dir}" "${bridge}" "${ignore}" || return 1
  name="$(cat "${dir}/name")"
  "${virsh[@]}" net-define "${dir}/net.xml" >/dev/null || return 1
  if ! { "${virsh[@]}" net-start "${name}" && "${virsh[@]}" net-autostart "${name}"; } >/dev/null; then
    # Left defined, it would keep the bridge's name from every network made later.
    "${virsh[@]}" net-destroy "${name}" >/dev/null 2>&1 || true
    "${virsh[@]}" net-undefine "${name}" >/dev/null 2>&1 || true
    return 1
  fi
  install -m 600 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${dir}/networks.json" "${NETWORKS_JSON}"
  log "Default network 'myNet' created ($(cat "${dir}/cidr"), bridge ${bridge})"
  rm -rf "${dir}"
}

if [[ -f "${NETWORKS_JSON}" ]]; then
  log "Networks are set up already - leaving them as they are"
else
  info "Creating a default NAT network, 'myNet'..."
  seed_default_network || warn "No default network was made. Add one on the Networks page before you create a VM."
fi

# Which version was finished on this host, for update.sh and the dashboard. Before the start, as that
# is when VirtPilot looks for it.
node -p "require('${INSTALL_DIR}/packages/backend/package.json').version" > "${INSTALL_DIR}/.installed-version"
if systemctl restart virtpilot && sleep 2 && systemctl is-active --quiet virtpilot; then
  log "VirtPilot service started"
else
  rm -f "${INSTALL_DIR}/.installed-version"
  warn "Service may not have started cleanly. Check: journalctl -u virtpilot -n 30"
fi

# ─── Connection info ──────────────────────────────────────────────────────────
HOST_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
HOST_IP="${HOST_IP:-<your-server-ip>}"

echo ""
echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${BOLD}  VirtPilot is installed and running!${NC}"
echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
echo -e "  ${BOLD}Web UI:${NC}      ${CYAN}https://${HOST_IP}:${PUBLIC_PORT}${NC}"
echo -e "  ${BOLD}Password:${NC}    the one you just set"
echo ""
echo -e "  ${YELLOW}Note:${NC} The TLS certificate is self-signed, so your browser will"
echo -e "        warn on first visit. Click \"Advanced → Proceed\" to continue."
echo ""
echo -e "  ${BOLD}Front:${NC} nginx on :${PUBLIC_PORT} (TLS) → backend 127.0.0.1:${BACKEND_PORT} (HTTP)"
echo ""
echo -e "  ${BOLD}Useful commands:${NC}"
echo -e "    systemctl status virtpilot"
echo -e "    journalctl -u virtpilot -f"
echo -e "    systemctl restart virtpilot"
echo -e "    systemctl reload nginx          # after editing /etc/nginx/sites-available/virtpilot"
echo -e "    nginx -t                        # validate nginx config"
echo ""
