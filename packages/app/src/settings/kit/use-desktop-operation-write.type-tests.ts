import type { SettingsRowWrite } from './settings-row-write';
import type { useDesktopOperationWrite } from './use-desktop-operation-write';

declare const write: ReturnType<typeof useDesktopOperationWrite<string, never>>;

export function commitDesktopOperation(onSaved: () => void, onFailed: () => void) {
  const withFailure = { onSaved, onFailed };
  const withConfirmation = { onSaved, confirmation: 'Saved' };
  const withPageClose = { onSaved, closingPage: true };

  write.commit('sync');
  write.commit('sync', { onSaved });
  // @ts-expect-error -- Desktop operations do not call onFailed.
  write.commit('sync', withFailure);
  // @ts-expect-error -- Desktop operations do not use a confirmation option.
  write.commit('sync', withConfirmation);
  // @ts-expect-error -- Desktop operations do not use a closingPage option.
  write.commit('sync', withPageClose);
}

export const bindToSettingsRow = (): SettingsRowWrite<string, void> =>
  // @ts-expect-error -- A full settings row can pass handlers unsupported by desktop operations.
  write;
