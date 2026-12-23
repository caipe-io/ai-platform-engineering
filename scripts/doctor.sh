#!/usr/bin/env bash
# Read-only checks for a fresh clone. Keep going so contributors see every fix.
set -u
failures=0
warnings=0

pass() { printf '  OK    %s\n' "$1"; }
fail() { printf '  FAIL  %s — %s\n' "$1" "$2"; failures=$((failures + 1)); }
warn() { printf '  WARN  %s — %s\n' "$1" "$2"; warnings=$((warnings + 1)); }

echo 'Git and commit sign-off'
if git --version >/dev/null 2>&1; then
  pass Git
  for key in user.name user.email; do
    if [[ -n $(git config --get "$key" 2>/dev/null) ]]; then
      pass "Git $key configured"
    else
      fail "Git $key missing" "Run git config $key followed by your own value before signing off."
    fi
  done
else
  fail 'Git unavailable' 'Install Git and check PATH.'
fi

echo 'Python'
if uv --version >/dev/null 2>&1; then
  pass uv
  requirement=$(sed -n 's/^requires-python *= *"\([^"]*\)".*/\1/p' pyproject.toml)
  if [[ -z $requirement ]]; then
    fail 'Python requirement unknown' 'Check requires-python in pyproject.toml.'
  elif uv python find --offline --no-python-downloads "$requirement" >/dev/null 2>&1; then
    pass "Python $requirement available to uv"
  else
    fail "Python $requirement unavailable" "Run uv python install '$requirement'."
  fi
else
  fail 'uv unavailable' 'Install uv from https://docs.astral.sh/uv/ and rerun to check Python.'
fi

echo 'UI and docs'
minimum=$(<.nvmrc)
IFS=. read -r major minor patch <<< "$minimum"
version=$(node --version 2>/dev/null)
# The UI and docs accept newer patches and minors within the pinned major.
if [[ $version =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] &&
   (( BASH_REMATCH[1] == major && (BASH_REMATCH[2] > minor ||
      (BASH_REMATCH[2] == minor && BASH_REMATCH[3] >= patch)) )); then
  pass "Node.js $version"
else
  fail "Node.js ${version:-unavailable}" "Use Node.js $minimum (nvm install && nvm use)."
fi
if npm --version >/dev/null 2>&1; then
  pass npm
else
  fail 'npm unavailable' 'Install npm with the supported Node.js version.'
fi

echo 'Local stack'
if docker --version >/dev/null 2>&1; then
  pass 'Docker CLI'
  # A stale remote Docker context can otherwise stall the remaining checks.
  probe=(docker info)
  if command -v timeout >/dev/null 2>&1; then
    probe=(timeout 10 docker info)
  elif command -v gtimeout >/dev/null 2>&1; then
    probe=(gtimeout 10 docker info)
  fi
  if "${probe[@]}" >/dev/null 2>&1; then
    pass 'Docker daemon reachable'
  else
    fail 'Docker daemon unreachable' 'Start Docker and check your context and socket permissions.'
  fi
  if docker compose version >/dev/null 2>&1; then
    pass 'Docker Compose'
  else
    fail 'Docker Compose unavailable' 'Install the Docker Compose plugin.'
  fi
else
  fail 'Docker CLI unavailable' 'Install Docker with the Compose plugin.'
fi
if [[ -f .env ]]; then
  pass '.env present'
else
  warn '.env missing' 'For Compose, copy .env.example to .env and configure it locally.'
fi

echo 'Chart development (optional)'
for tool in helm helm-docs yq; do
  if command -v "$tool" >/dev/null 2>&1; then
    pass "$tool"
  elif [[ $tool == helm ]]; then
    warn 'Helm missing' 'See the Helm installation link in CONTRIBUTING.md.'
  else
    warn "$tool missing" "Run make check-$tool for installation instructions."
  fi
done

printf '\nFailures %d | Warnings %d\n' "$failures" "$warnings"
(( failures == 0 ))
