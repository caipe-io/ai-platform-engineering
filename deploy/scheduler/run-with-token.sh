#!/bin/sh
# Preserve the image's normal command after loading the installation credential.
set -eu

if [ -z "${SCHEDULER_SERVICE_TOKEN:-}" ]; then
  SCHEDULER_SERVICE_TOKEN=$(cat /run/caipe-scheduler/token)
fi
case "$SCHEDULER_SERVICE_TOKEN" in
  caipe-scheduler-local-token|dev-only-not-a-real-token|*[![:graph:]]*)
    echo 'Invalid scheduler service credential' >&2
    exit 1
    ;;
esac
if [ "${#SCHEDULER_SERVICE_TOKEN}" -lt 32 ]; then
  echo 'Scheduler service credential must contain at least 32 characters' >&2
  exit 1
fi
export SCHEDULER_SERVICE_TOKEN
exec "$@"
