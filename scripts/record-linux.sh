#!/usr/bin/env bash
set -euo pipefail
set -x

###############################################################################
# privledger record-linux.sh
###############################################################################

FF_PID=""
STOP_SENT=""
WAIT_INTERRUPTED=""

on_int() {
  WAIT_INTERRUPTED=1
  # Idempotence guard — ensures exactly one graceful stop is issued
  if [[ -n "${STOP_SENT}" ]]; then return; fi
  STOP_SENT=1

  echo "[record] Graceful stop requested (sending 'q')" | tee -a "${LOG_FILE:-/dev/null}"
  if [[ -n "${FF_PID}" ]] && kill -0 "${FF_PID}" 2>/dev/null; then
    printf 'q\n' > "/proc/${FF_PID}/fd/0" 2>/dev/null || true
  fi
}

trap on_int INT

###############################################################################
# Required environment
###############################################################################

VIDEO_DEV="${VIDEO_DEV:?VIDEO_DEV not set}"
AUDIO_SRC="${AUDIO_SRC:?AUDIO_SRC not set}"
VAAPI_DEV="${VAAPI_DEV:?VAAPI_DEV not set}"

###############################################################################
# Paths
###############################################################################

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VLOG_DIR="${ROOT_DIR}/vlog"
LOG_DIR="${ROOT_DIR}/logs"

mkdir -p "${VLOG_DIR}"
mkdir -p "${LOG_DIR}"

TIMESTAMP="${TIMESTAMP:?TIMESTAMP not set}"
OUT_FILE="${VLOG_DIR}/${TIMESTAMP}.mkv"
BAD_FILE="${OUT_FILE}.bad.mkv"
TMP_FILE="${OUT_FILE}.tmp.$$"
LOG_FILE="${LOG_DIR}/${TIMESTAMP}-record.log"

echo "[record] Starting capture at ${TIMESTAMP}" | tee -a "${LOG_FILE}"

###############################################################################
# Helpers: report why capture failed; mark artifact without deleting
###############################################################################

# The supervisor reads this to say why no video was saved.
report_reason() {
  printf '%s\n' "$1" > "${FAILURE_REASON_FILE:-/dev/null}"
}

fail() {
  echo "[record] ERROR: $1" | tee -a "${LOG_FILE}"
  report_reason "$1"
  exit 1
}

finalize_bad() {
  local reason="$1"
  report_reason "${reason}"

  echo "[record] Marking recording bad: ${reason}" | tee -a "${LOG_FILE}"

  if [[ -f "${TMP_FILE}" ]]; then
    mv "${TMP_FILE}" "${BAD_FILE}" || true
  fi

  exit 1
}

###############################################################################
# Preflight checks
###############################################################################

if [[ ! -e "${VAAPI_DEV}" ]]; then
  fail "VAAPI device missing: ${VAAPI_DEV}"
fi

if [[ ! -e "${VIDEO_DEV}" ]]; then
  fail "Video device missing: ${VIDEO_DEV}"
fi

if ! pactl list short sources | grep -q "${AUDIO_SRC}"; then
  fail "Pulse source not found: ${AUDIO_SRC}"
fi

if [[ -f "${OUT_FILE}" || -f "${BAD_FILE}" ]]; then
  fail "output artifact already exists for ${TIMESTAMP}"
fi

###############################################################################
# Run ffmpeg (background, supervised)
###############################################################################

ffmpeg -hide_banner -loglevel info \
  -init_hw_device vaapi=va:"${VAAPI_DEV}" -filter_hw_device va \
  -fflags +genpts \
  -f v4l2 -input_format mjpeg -framerate 30 -video_size 1920x1080 -i "${VIDEO_DEV}" \
  -f pulse -i "${AUDIO_SRC}" \
  -vf "hflip,format=nv12,hwupload" -c:v hevc_vaapi -qp 24 \
  -c:a flac -compression_level 1 -ar 48000 -ac 1 \
  -f matroska \
  "${TMP_FILE}" >> "${LOG_FILE}" 2>&1 &

FF_PID=$!

###############################################################################
# Wait safely (protect against set -e)
###############################################################################

# A trapped signal makes wait return before ffmpeg has exited. Wait again so the
# file is finalized and FF_EXIT is ffmpeg's own status, not the signal's.
set +e
while true; do
  WAIT_INTERRUPTED=""
  wait "${FF_PID}"
  FF_EXIT=$?
  if [[ -z "${WAIT_INTERRUPTED}" ]]; then break; fi
done
set -e

###############################################################################
# Validate ffmpeg exit
###############################################################################

# ffmpeg exits with the low byte of the negative errno: 240 is EBUSY.
if [[ ${FF_EXIT} -eq 240 ]]; then
  finalize_bad "Camera is in use by another program"
fi

if [[ ${FF_EXIT} -ne 0 && ${FF_EXIT} -ne 130 && ${FF_EXIT} -ne 255 ]]; then
  finalize_bad "ffmpeg exit ${FF_EXIT}, see logs/${TIMESTAMP}-record.log"
fi

###############################################################################
# Basic file sanity
###############################################################################

if [[ ! -s "${TMP_FILE}" ]]; then
  finalize_bad "empty file"
fi

sleep 1

###############################################################################
# Duration sanity check
###############################################################################

DURATION="$(
  ffprobe -v error \
    -select_streams v:0 \
    -show_entries format=duration \
    -of default=noprint_wrappers=1:nokey=1 \
    "${TMP_FILE}" 2>/dev/null || true
)"

if [[ "${DURATION}" == "N/A" || -z "${DURATION}" ]]; then
  echo "[record] Duration unavailable, accepting based on container integrity" | tee -a "${LOG_FILE}"
else
  if awk "BEGIN {exit !(${DURATION} > 0.5)}"; then
    :
  else
    finalize_bad "too short ${DURATION}"
  fi
fi

###############################################################################
# Atomic finalize (good path)
###############################################################################

mv "${TMP_FILE}" "${OUT_FILE}"

echo "[record] Capture complete → ${OUT_FILE}" | tee -a "${LOG_FILE}"
echo "[record] Duration: ${DURATION}s" | tee -a "${LOG_FILE}"

exit 0
