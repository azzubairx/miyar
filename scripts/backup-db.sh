#!/usr/bin/env bash
# ============================================================================
# مِعيار — compressed PostgreSQL backup
# ============================================================================
# Usage:
#   DATABASE_URL=postgres://... scripts/backup-db.sh
#   BACKUP_DIR=/var/backups/miyar RETENTION_DAYS=30 scripts/backup-db.sh
#
# Produces a custom-format dump (compressed, restorable with pg_restore) plus
# a SHA-256 checksum. Old backups are pruned only when they match this script's
# own filename pattern.
# ============================================================================
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASENAME="miyar-${STAMP}.dump"
TARGET="${BACKUP_DIR}/${BASENAME}"

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "pg_dump غير موجود. ثبّت عميل PostgreSQL أولًا." >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

echo "نسخ قاعدة البيانات إلى ${TARGET}"
pg_dump \
  --dbname="${DATABASE_URL}" \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges \
  --file="${TARGET}"

sha256sum "${TARGET}" > "${TARGET}.sha256"
chmod 600 "${TARGET}" "${TARGET}.sha256"

if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && (( RETENTION_DAYS > 0 )); then
  find "${BACKUP_DIR}" -maxdepth 1 -type f \
    \( -name 'miyar-*.dump' -o -name 'miyar-*.dump.sha256' \) \
    -mtime "+${RETENTION_DAYS}" -delete
fi

echo "اكتمل النسخ: ${TARGET}"
echo "استعادة: pg_restore --dbname=\"\$DATABASE_URL\" --clean --if-exists ${TARGET}"
