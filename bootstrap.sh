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

REPO_URL="https://github.com/ptmplop/virtPilot.git"
INSTALL_DIR="/usr/local/virtpilot"

# Pin to the latest published release by default. Operators can override with
# VP_REF=main for development checkouts, or VP_REF=v1.20.0 for a specific
# version. Pinning means a compromise of `main` doesn't auto-deploy to every
# new install — you have to explicitly opt in to a tag that's been signed off.
VP_REF="${VP_REF:-}"

# ─── Pre-flight ───────────────────────────────────────────────────────────────
echo -e "${BOLD}  VirtPilot - Bootstrap${NC}"
echo -e "  Clones VirtPilot to ${INSTALL_DIR} and runs the installer\n"

if [[ $EUID -ne 0 ]]; then
  die "Run as root: curl -fsSL <bootstrap-url> | sudo bash"
fi

# Architecture must be amd64/x86_64
ARCH="$(uname -m)"
if [[ "${ARCH}" != "x86_64" ]]; then
  die "Unsupported architecture: ${ARCH}. VirtPilot supports amd64 (x86_64) only."
fi

# OS must be Ubuntu 24.04 — fail fast before we install git or clone
if [[ ! -r /etc/os-release ]]; then
  die "/etc/os-release not found - cannot verify OS. VirtPilot supports Ubuntu 24.04 only."
fi
# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != "ubuntu" ]] || [[ "${VERSION_ID:-}" != "24.04" ]]; then
  die "Unsupported OS: ${PRETTY_NAME:-unknown}. VirtPilot supports Ubuntu 24.04 only."
fi

# ─── Ensure git + curl/jq are present ────────────────────────────────────────
need_install=()
command -v git >/dev/null 2>&1 || need_install+=(git)
command -v curl >/dev/null 2>&1 || need_install+=(curl)
command -v jq >/dev/null 2>&1 || need_install+=(jq)
if [[ ${#need_install[@]} -gt 0 ]]; then
  info "Installing prerequisites: ${need_install[*]}..."
  apt_update
  apt_install "${need_install[@]}"
fi

# ─── Resolve the ref to deploy ───────────────────────────────────────────────
if [[ -z "${VP_REF}" ]]; then
  info "Resolving latest VirtPilot release..."
  if VP_REF="$(curl -fsSL --max-time 15 \
      'https://api.github.com/repos/ptmplop/virtPilot/releases/latest' \
      | jq -r '.tag_name')" && [[ -n "${VP_REF}" && "${VP_REF}" != "null" ]]; then
    log "Will check out ${VP_REF} (latest release)"
  else
    die "Failed to resolve the latest release tag. Set VP_REF=v<version> manually, or VP_REF=main to track main."
  fi
else
  log "Using VP_REF=${VP_REF}"
fi

# ─── Clone or update ──────────────────────────────────────────────────────────
# After v1.21.0 install.sh chowns the repo to the unprivileged virtpilot user,
# so when we re-run as root git refuses to operate on it ("dubious ownership").
# Pass safe.directory inline via `-c` on every invocation — that's immune to
# whatever HOME resolution happens under `curl | sudo bash` (a `git config
# --global` write under that flow can land somewhere git won't read back).
GIT_SAFE=(git -c "safe.directory=${INSTALL_DIR}")
# Also persist it where future tooling will look, best-effort, and once however often this runs.
git config --system --fixed-value --replace-all safe.directory "${INSTALL_DIR}" "${INSTALL_DIR}" 2>/dev/null || true

if [[ -d "${INSTALL_DIR}/.git" ]]; then
  info "Existing clone found at ${INSTALL_DIR} - fetching..."
  cd "${INSTALL_DIR}"
  "${GIT_SAFE[@]}" fetch --quiet --tags --prune origin
  # `fetch` only advances origin/<branch>, never the local branch of the same
  # name — so resetting to a bare "main" would redeploy whatever commit this
  # clone last had while cheerfully printing "Updated". Prefer the
  # remote-tracking ref when one exists; the default tag-pinned path has no
  # refs/remotes entry and falls through unchanged.
  TARGET_REF="${VP_REF}"
  if "${GIT_SAFE[@]}" show-ref --verify --quiet "refs/remotes/origin/${VP_REF}"; then
    TARGET_REF="refs/remotes/origin/${VP_REF}"
  fi
  "${GIT_SAFE[@]}" reset --hard --quiet "${TARGET_REF}"
  log "Updated to $("${GIT_SAFE[@]}" rev-parse --short HEAD) (${VP_REF})"
elif [[ -e "${INSTALL_DIR}" ]]; then
  die "${INSTALL_DIR} exists but is not a git clone - refusing to overwrite. Move or remove it and re-run."
else
  info "Cloning ${REPO_URL} → ${INSTALL_DIR}..."
  git clone --quiet "${REPO_URL}" "${INSTALL_DIR}"
  cd "${INSTALL_DIR}"
  "${GIT_SAFE[@]}" fetch --quiet --tags
  "${GIT_SAFE[@]}" checkout --quiet "${VP_REF}"
  log "Cloned and checked out ${VP_REF}"
fi

# ─── Hand off to installer ────────────────────────────────────────────────────
cd "${INSTALL_DIR}"
exec bash install.sh "$@"
