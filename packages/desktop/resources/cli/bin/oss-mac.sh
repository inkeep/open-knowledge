#!/bin/bash
set -eu
source_path=$0
while [[ -L "$source_path" ]]; do
  dir=$(dirname "$source_path")
  source_path=$(readlink "$source_path")
  [[ "$source_path" = /* ]] || source_path=$dir/$source_path
done
bin=$(CDPATH= cd -P "$(dirname "$source_path")" && pwd)
root=$(CDPATH= cd -P "$bin/../../.." && pwd)
runtime="$root/MacOS/OpenKnowledge-OSS"
cli="$bin/../dist/cli.mjs"
if [[ ! -x "$runtime" || ! -f "$cli" ]]; then
  echo "The OpenKnowledge-OSS installation is incomplete. Rebuild it from source." >&2
  echo '{"error":"ok-bundle-missing","hint":"The OpenKnowledge-OSS installation is incomplete. Rebuild it from source."}' >&2
  exit 69
fi
helper="$root/Frameworks/OpenKnowledge-OSS Server.app/Contents/MacOS/OpenKnowledge-OSS Helper"
if [[ -x "$helper" ]]; then runtime=$helper; fi
export OK_NODE_OPTIONS="${NODE_OPTIONS-}"
unset NODE_OPTIONS
export ELECTRON_RUN_AS_NODE=1
exec "$runtime" "$cli" "$@"
