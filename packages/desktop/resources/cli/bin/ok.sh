#!/usr/bin/env bash

function app_realpath() {
  SOURCE=$1
  while [ -h "$SOURCE" ]; do
    DIR=$(dirname "$SOURCE")
    SOURCE=$(readlink "$SOURCE")
    [[ $SOURCE != /* ]] && SOURCE=$DIR/$SOURCE
  done
  SOURCE_DIR="$( cd -P "$( dirname "$SOURCE" )" >/dev/null 2>&1 && pwd )"
  echo "${SOURCE_DIR%%${SOURCE_DIR#*.app}}"
}

if [ -n "$APP_BUNDLE_DIR" ]; then
  APP_PATH="$APP_BUNDLE_DIR"
else
  APP_PATH="$(app_realpath "${BASH_SOURCE[0]}")"
fi

if [ -z "$APP_PATH" ]; then
  echo "OpenKnowledge CLI cannot find its app bundle. Reinstall from the OpenKnowledge DMG." >&2
  echo "{\"error\":\"ok-wrapper-resolution-failed\",\"hint\":\"The ok.sh wrapper could not resolve its enclosing .app bundle. Reinstall OpenKnowledge from the DMG, or npm install -g @inkeep/openknowledge for terminal access.\",\"source\":\"${BASH_SOURCE[0]}\"}" >&2
  exit 69
fi

CONTENTS="$APP_PATH/Contents"
APP_NAME="$(basename "$APP_PATH" .app)"
ELECTRON="$CONTENTS/MacOS/$APP_NAME"
CLI="$CONTENTS/Resources/cli/dist/cli.mjs"

if [ ! -f "$CLI" ] || [ ! -x "$ELECTRON" ]; then
  echo "OpenKnowledge has been removed. Reinstall from the OpenKnowledge DMG." >&2
  echo '{"error":"ok-bundle-missing","hint":"OpenKnowledge app appears to have been removed. Reinstall from the DMG, or remove OpenKnowledge entries from your MCP config."}' >&2
  exit 69
fi

# UPSTREAM(electron@45.8.2): in Node mode the cloned helper needs the " Helper"
#   suffix to find the outer app. Using the Server bundle's name causes SIGTRAP.
RUNTIME="$ELECTRON"
case "$1" in
  mcp|start)
    HELPER="$CONTENTS/Frameworks/$APP_NAME Server.app/Contents/MacOS/$APP_NAME Helper"
    if [ -x "$HELPER" ]; then
      RUNTIME="$HELPER"
    fi
    ;;
esac

export OK_NODE_OPTIONS="$NODE_OPTIONS"
unset NODE_OPTIONS
export ELECTRON_RUN_AS_NODE=1

if [ -t 2 ] || [ ! -x /usr/bin/perl ] || ! command true 3>&2 2>/dev/null; then
  exec "$RUNTIME" "$CLI" "$@"
fi
OK_STDERR=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/openknowledge.XXXXXX" 2>/dev/null) || exec "$RUNTIME" "$CLI" "$@"
if ! /usr/bin/mkfifo "$OK_STDERR/fifo" 2>/dev/null; then
  /bin/rm -rf "$OK_STDERR"
  exec "$RUNTIME" "$CLI" "$@"
fi
exec 5<>"$OK_STDERR/fifo" 4>"$OK_STDERR/fifo" 6<"$OK_STDERR/fifo" 5>&-
/bin/rm -rf "$OK_STDERR"
(
  trap '' HUP INT TERM
  exec /usr/bin/env -i /usr/bin/perl -e '
my ($held, $mid) = ("", 0);
my $cert = "ERROR: failed to copy trust settings of system certificate";
my $sign = "ERROR:electron/shell/common/mac/codesign_util.cc:";
sub starts { my ($s, $whole) = @_; substr($whole, 0, length $s) eq $s }
sub viable { my $h = shift; starts($h, $cert) || $h =~ /^\Q$cert\E-?[0-9]*\z/ || $h =~ m{^\[[0-9]*(?:/[0-9.]*)?\z} || ($h =~ m{^\[[0-9]+/[0-9.]+:(.*)\z}s && (starts($1, $sign) || $1 =~ /^\Q$sign\E[0-9]*(?:\] .*)?\z/s)) }
sub noise { $_[0] =~ /^\Q$cert\E-?[0-9]+\n\z/ || $_[0] =~ m{^\[[0-9]+/[0-9.]+:\Q$sign\E[0-9]+\] } }
sub emit { my $s = shift; while (length $s) { my $n = syswrite(STDOUT, $s); if (defined $n) { substr($s, 0, $n) = ""; next; } $!{EAGAIN} || $!{EINTR} or exit 0; my $w = ""; vec($w, 1, 1) = 1; select(undef, $w, undef, undef); } }
while (sysread(STDIN, my $chunk, 65536)) {
  my $out = "";
  for my $part (split /(?<=\n)/, $chunk) {
    if ($mid) { $out .= $part; $mid = $part !~ /\n\z/; next; }
    $held .= $part;
    if ($held =~ /\n\z/) { $out .= $held unless noise($held); $held = ""; }
    elsif (!viable($held)) { $out .= $held; $held = ""; $mid = 1; }
  }
  emit($out);
}
emit($held);
'
) <&6 6<&- 4>&- >&2 &
exec 6<&- 2>&4 4>&-
exec "$RUNTIME" "$CLI" "$@"
