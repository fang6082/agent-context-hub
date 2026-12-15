#!/bin/sh
# Sync LLM provider entries from the DSH desktop profile into an ACP profile,
# so `dsh --profile acp` (and Agent Context Hub) exposes the same model catalog.
#
# Usage:
#   scripts/sync-dsh-models.sh [target-acp-profile-dir]
#
# Default target: the repo-local .dsh-home profile used by the workbench.
set -eu

REAL_HOME="${DSH_DESKTOP_HOME:-$HOME/Library/Application Support/dsh-desktop/harness}"
DESKTOP_PATCH="$REAL_HOME/profiles/desktop/cordis.patch.yml"
TARGET_DIR="${1:-$(dirname "$0")/../.dsh-home/profiles/acp}"
TARGET_PATCH="$TARGET_DIR/cordis.patch.yml"

# Entries that contribute LLM providers or model routing. UI-only entries are excluded.
KEEP_IDS='agent-default-model|llm-pi-ai|llm-retry|llm-deepseek-account|llm-deepseek-api-key|vision-router|dsh-connect-workbuddy'

if [ ! -f "$DESKTOP_PATCH" ]; then
  echo "desktop profile patch not found: $DESKTOP_PATCH" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
{
  echo '# Synced LLM providers from the desktop profile so ACP sessions expose the same model catalog.'
  echo '# Regenerate with scripts/sync-dsh-models.sh'
  awk -v keep="$KEEP_IDS" '
    BEGIN { n = split(keep, ids, "|"); for (i = 1; i <= n; i++) wanted[ids[i]] = 1; emit = 0 }
    /^- id:/ {
      id = $3
      gsub(/["'"'"']/, "", id)
      emit = (id in wanted)
    }
    emit { print }
  ' "$DESKTOP_PATCH"
} > "$TARGET_PATCH"

echo "synced $DESKTOP_PATCH -> $TARGET_PATCH"
