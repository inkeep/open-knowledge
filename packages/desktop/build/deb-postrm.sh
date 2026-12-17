#!/bin/bash

# UPSTREAM(electron-builder@26.16.1): rpm runs the new package's %post BEFORE the
#   old package's %postun, so an unguarded teardown deletes the symlinks the
#   upgrade just installed. $1 is an rpm instance count or a dpkg action word.
case "$1" in
    upgrade | failed-upgrade | abort-upgrade | [1-9]*) exit 0 ;;
esac

unload_apparmor_profile() {
    local profile="$1"
    if [ -f "$profile" ] && ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null && apparmor_status --enabled >/dev/null 2>&1; then
        apparmor_parser -R "$profile" >/dev/null 2>&1 || true
    fi
}

if [ '${executable}' = openknowledge-oss ]; then
    profile='/etc/apparmor.d/openknowledge-oss-userns'
    if [ -f "$profile" ] && [ ! -L "$profile" ] && grep -Fq 'profile "openknowledge-oss" "/opt/OpenKnowledge-OSS/openknowledge-oss"' "$profile"; then
        unload_apparmor_profile "$profile"
        rm -f "$profile"
    fi
else
    for profile in '/etc/apparmor.d/${executable}-userns' '/etc/apparmor.d/${executable}'; do
        unload_apparmor_profile "$profile"
        rm -f "$profile"
    done
fi

CLI_LINK=/usr/bin/openknowledge
if [ -L "$CLI_LINK" ]; then
  if [ '${executable}' = openknowledge-oss ] && [ "$(readlink "$CLI_LINK")" != '/opt/OpenKnowledge-OSS/resources/cli/bin/ok.sh' ]; then exit 0; fi
  case "$(readlink "$CLI_LINK")" in
    '/opt/${sanitizedProductName}/'*) rm -f "$CLI_LINK" ;;
  esac
fi
