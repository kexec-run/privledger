#!/usr/bin/env bash
# Stands in for record-linux.sh and record-mac.sh in the browser tests, so the
# real privledger.py runs without a camera.
set -euo pipefail

ROOT_DIR="${PRIVLEDGER_E2E_ROOT:?required to run the fake capture safely}"
STATE_DIR="${ROOT_DIR}/.privledger"
MODE="$(cat "${STATE_DIR}/e2e-recorder-mode" 2>/dev/null || echo normal)"
case "$0" in
  *record-mac.sh) SUFFIX=".mov" ;;
  *) SUFFIX=".mkv" ;;
esac

finish() {
  echo "fake media" > "${ROOT_DIR}/vlog/${TIMESTAMP}${SUFFIX}"
  exit 0
}
trap finish INT TERM

echo "${TIMESTAMP}" >> "${STATE_DIR}/e2e-fake-ids"

if [[ "${MODE}" == "camera-missing" ]]; then
  echo "Video device missing: /dev/fake-camera" > "${FAILURE_REASON_FILE}"
  exit 1
fi
if [[ "${MODE}" == "ends-early" ]]; then
  sleep 0.5
  finish
fi
while true; do sleep 0.05; done
