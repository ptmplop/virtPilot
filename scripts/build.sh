#!/usr/bin/env bash
# build.sh [user]   For install.sh and update.sh, as root: installs the dependencies and builds this
# version beside the one that is here, as that user, and puts it in place once all of it is there.
#
# `npm ci` begins by deleting what is installed. After a download that broke off, or a build that ran
# out of memory, VirtPilot ran on until it was next restarted, and then no more.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Not inside it, where Node.js and TypeScript would look for packages in the old version's too.
NEXT="$(dirname "${ROOT}")/.virtpilot-build"
AS=()
[[ -z "${1:-}" ]] || AS=(sudo -u "$1")

rm -rf "${NEXT}"
trap 'rm -rf "${NEXT}"' EXIT
mkdir "${NEXT}"
[[ -z "${1:-}" ]] || chown "$1:" "${NEXT}"
tar -C "${ROOT}" -c --exclude=node_modules --exclude=dist --exclude=.env package.json package-lock.json packages | "${AS[@]}" tar -C "${NEXT}" -x

cd "${NEXT}"
"${AS[@]}" npm ci --no-fund --no-audit
"${AS[@]}" npm run build

cd "${ROOT}"
mkdir "${NEXT}/before"
for part in node_modules packages/{backend,frontend}/{node_modules,dist}; do
  [[ ! -e "${part}" ]] || mv "${part}" "${NEXT}/before/${part//\//-}"
  [[ ! -e "${NEXT}/${part}" ]] || mv "${NEXT}/${part}" "${part}"
done
