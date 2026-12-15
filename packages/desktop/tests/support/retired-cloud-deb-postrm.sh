#!/bin/bash

case "$1" in
    upgrade | failed-upgrade | abort-upgrade | [1-9]*) exit 0 ;;
esac

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove 'openknowledge-cloud' '/usr/bin/openknowledge-cloud'
else
    rm -f '/usr/bin/openknowledge-cloud'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/openknowledge-cloud'

if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  rm -f "$APPARMOR_PROFILE_DEST"
fi

CLI_LINK=/usr/bin/open-knowledge-cloud
if [ -L "$CLI_LINK" ]; then
  case "$(readlink "$CLI_LINK")" in
    '/opt/OpenKnowledge Cloud/'*) rm -f "$CLI_LINK" ;;
  esac
fi
