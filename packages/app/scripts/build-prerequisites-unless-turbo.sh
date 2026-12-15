#!/bin/sh
if [ -n "$TURBO_HASH" ]; then
  echo "[predev] workspace prerequisite build skipped (running inside a turbo task, whose dependsOn already built them)"
  exit 0
fi
exec turbo run build --filter=@inkeep/openknowledge-local-brain
