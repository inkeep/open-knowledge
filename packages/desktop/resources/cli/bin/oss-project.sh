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
cli="$bin/../project/openknowledge.mjs"
if [[ ! -x "$runtime" || ! -f "$cli" ]]; then
  echo "The OpenKnowledge-OSS installation is incomplete. Rebuild it from source." >&2
  exit 69
fi
helper="$root/Frameworks/OpenKnowledge-OSS Server.app/Contents/MacOS/OpenKnowledge-OSS Helper"
if [[ -x "$helper" ]]; then runtime=$helper; fi
export OK_NODE_OPTIONS="${NODE_OPTIONS-}"
unset NODE_OPTIONS
export ELECTRON_RUN_AS_NODE=1
export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY-1}"
ok_via_proxy=
case "${OK_LOOPBACK_VIA_SANDBOX_PROXY-}" in
  '') ;;
  codex)
    [ "${CODEX_NETWORK_PROXY_ACTIVE-}" = 1 ] && case "${http_proxy-${HTTP_PROXY-}}" in
      http://127.0.0.1:* | http://localhost:*) ok_via_proxy=1 ;;
    esac
    ;;
  *) [ -n "${SANDBOX_RUNTIME-}" ] && ok_via_proxy=1 ;;
esac
if [ -n "$ok_via_proxy" ]; then
  ok_bypass=
else
  ok_bypass=${no_proxy-${NO_PROXY-}}
  [ "$ok_bypass" = "*" ] || ok_bypass="localhost,127.0.0.1,::1${ok_bypass:+,$ok_bypass}"
fi
export NO_PROXY="$ok_bypass" no_proxy="$ok_bypass"
exec "$runtime" "$cli" "$@"
