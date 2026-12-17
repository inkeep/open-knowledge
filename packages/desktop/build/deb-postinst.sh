#!/bin/bash

# UPSTREAM(electron-builder@26.16.1): FpmTarget runs this file through its macro
#   templater before packaging, so every dollar-brace sequence is a macro and an
#   unknown name throws at build time. Bash variables here use the $NAME form.

if [ '${executable}' != openknowledge-oss ] && type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}' >/dev/null 2>&1 || true
fi

if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

if [ '${executable}' != openknowledge-oss ]; then
  rm -f '/etc/apparmor.d/${executable}'
fi

if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}-userns'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    if [ '${executable}' = openknowledge-oss ] && { [ -L "$APPARMOR_PROFILE_TARGET" ] || { [ -e "$APPARMOR_PROFILE_TARGET" ] && ! cmp -s "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"; }; }; then
      echo "Existing OpenKnowledge-OSS AppArmor profile left unchanged." >&2
      exit 1
    fi
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

for RETIRED_LINK in /usr/bin/ok /usr/bin/open-knowledge; do
    if [ -L "$RETIRED_LINK" ]; then
        case "$(readlink "$RETIRED_LINK")" in
          '/opt/${sanitizedProductName}/'*) rm -f "$RETIRED_LINK" || true ;;
        esac
    fi
done

install_cli_link() {
    if [ -e "$2" ] || [ -L "$2" ]; then
        if [ '${executable}' = openknowledge-oss ] && [ "$(readlink "$2")" != "$1" ]; then
            echo "Existing $2 left unchanged." >&2
            return 1
        fi
        case "$(readlink "$2")" in
          '/opt/${sanitizedProductName}/'* | /etc/alternatives/*) ;;
          *) return 0 ;;
        esac
    fi
    ln -sf "$1" "$2"
}

OK_WRAPPER='/opt/${sanitizedProductName}/resources/cli/bin/ok.sh'
if [ -f "$OK_WRAPPER" ]; then
    chmod 0755 "$OK_WRAPPER" || true
    install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge
fi
