#!/usr/bin/env bash
# Stub bodies expand their arguments only when the doctor runs them.
# shellcheck disable=SC2016
# Exercise the real Make target with a controlled PATH and no local credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/bin" "$root/scripts"
cp Makefile .nvmrc pyproject.toml "$root/"
cp scripts/doctor.sh "$root/scripts/"
make_bin=$(command -v make)
ln -s /bin/bash "$root/bin/bash"
ln -s "$(command -v sed)" "$root/bin/sed"
cd "$root"

stub() {
  printf '#!/bin/bash\n%s\n' "$2" > "bin/$1"
  chmod +x "bin/$1"
}

doctor() {
  PATH="$root/bin" "$make_bin" doctor 2>&1
}

# Several missing tools should produce one actionable report.
if report=$(doctor); then exit 1; fi
for hint in 'Install Git' 'Install uv' 'nvm use' 'Install npm' 'Install Docker' 'make check-yq'; do
  grep -Fq "$hint" <<< "$report"
done

stub git 'echo private-identity'
stub uv '[[ $1 == --version || "$*" == "python find --offline --no-python-downloads "* ]]'
stub node 'echo "v$(<.nvmrc)"'
stub npm '[[ $1 == --version ]]'
stub docker '[[ $1 == --version || $1 == info || "$*" == "compose version" ]]'
report=$(doctor)
[[ $report == *"Failures 0 | Warnings 4"* && $report != *private-identity* && ! -e .env ]]

# An environment file must never be executed or printed.
printf '%s\n' 'VALUE=private-value' 'touch should-not-exist' > .env
ln -s "$(command -v touch)" bin/touch
for tool in helm helm-docs yq; do stub "$tool" 'exit 0'; done
report=$(doctor)
[[ $report == *"Failures 0 | Warnings 0"* && $report != *private-value* && ! -e should-not-exist ]]

# Accept compatible newer patches but reject the next major version.
stub node 'IFS=. read -r major minor patch < .nvmrc; echo "v$major.$minor.$((patch + 1))"'
doctor >/dev/null
stub node 'IFS=. read -r major rest < .nvmrc; echo "v$((major + 1)).0.0"'
if report=$(doctor); then exit 1; fi
grep -Fq 'nvm use' <<< "$report"

stub node 'echo v1.0.0'
stub git '[[ $1 == --version ]]'
stub uv '[[ $1 == --version ]]'
stub docker '[[ $1 == --version ]]'
if report=$(doctor); then exit 1; fi
for hint in 'user.email missing' 'user.name missing' 'uv python install' 'nvm use' 'Start Docker' 'Compose plugin'; do
  grep -Fq "$hint" <<< "$report"
done
echo 'Contributor setup diagnostics passed.'
