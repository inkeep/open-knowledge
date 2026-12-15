#!/bin/bash

# UPSTREAM(electron-builder@26.16.1): rpm runs the new package's %post BEFORE the
#   old package's %postun, so an unguarded teardown deletes the symlinks the
#   upgrade just installed. $1 is an rpm instance count or a dpkg action word.
case "$1" in
    upgrade | failed-upgrade | abort-upgrade | [1-9]*) exit 0 ;;
esac

rm -f '/etc/apparmor.d/${executable}-userns' '/etc/apparmor.d/${executable}'

CLI_LINK=/usr/bin/openknowledge
if [ -L "$CLI_LINK" ]; then
  case "$(readlink "$CLI_LINK")" in
    '/opt/${sanitizedProductName}/'*) rm -f "$CLI_LINK" ;;
  esac
fi
