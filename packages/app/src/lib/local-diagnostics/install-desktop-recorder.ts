import { QueryObserver } from '@tanstack/react-query';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { deviceSettingsReadOptions } from '@/settings/root/device-settings';
import { namedSettingEntry } from '@/settings/root/setting-names';
import { type FollowRecording, installLocalDiagnosticRecorder } from './install-recorder';

// precedent #project-scope-as-one-unit app-wide: a desktop window records once for the page's life, however many times its start runs.
let uninstall: (() => void) | null = null;

export function installDesktopLocalDiagnosticRecorder(): () => void {
  uninstall ??= install();
  return uninstall;
}

function install(): () => void {
  const { thisComputer } = clients();
  if (thisComputer === null)
    throw new Error('A desktop window records diagnostics through its this-computer clients.');
  const client = thisComputer.deviceSettings;
  const follow: FollowRecording = (name, apply) => {
    const observer = new QueryObserver(queryClient, {
      ...deviceSettingsReadOptions({
        computer: 'device',
        client,
        unavailable: client.isUnavailable(),
      }),
      enabled: false,
    });
    const refresh = () => {
      const read = observer.getCurrentResult();
      if (read.status === 'success') apply(namedSettingEntry(read.data, name));
    };
    const stopObserving = observer.subscribe(refresh);
    refresh();
    return stopObserving;
  };
  const stop = installLocalDiagnosticRecorder(follow);
  return () => {
    stop();
    uninstall = null;
  };
}
