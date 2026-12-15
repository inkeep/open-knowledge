import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import { flushDesktopLogger, getLogger } from './desktop-logger.ts';
import { type RestoreFocusDeps, whenWindowRevealed } from './restore-focus.ts';

export interface ErrorDialogHost {
  showMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  showMessageBox(window: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
}

function logShowFailure(title: string, err: unknown): void {
  getLogger('dialog').error({ title, err }, 'error dialog failed to show');
}

export function showErrorDialog(
  host: ErrorDialogHost,
  parent: BrowserWindow | null,
  title: string,
  body: string,
  { attachedType = 'error' }: { readonly attachedType?: 'info' | 'error' } = {},
): Promise<void> {
  const options: MessageBoxOptions = {
    type: 'error',
    title,
    message: title,
    detail: body,
    buttons: ['OK'],
    defaultId: 0,
    noLink: true,
  };
  let shown: Promise<MessageBoxReturnValue>;
  try {
    shown =
      parent !== null && !parent.isDestroyed()
        ? host.showMessageBox(parent, { ...options, type: attachedType })
        : host.showMessageBox(options);
  } catch (err) {
    logShowFailure(title, err);
    return Promise.resolve();
  }
  return shown.then(
    () => undefined,
    (err: unknown) => logShowFailure(title, err),
  );
}

async function revealedParent(
  parent: BrowserWindow | null,
  reveal: RestoreFocusDeps,
): Promise<BrowserWindow | null> {
  if (parent === null) return null;
  await whenWindowRevealed(parent, reveal);
  return !parent.isDestroyed() && parent.isVisible() ? parent : null;
}

export function showErrorDialogOnceVisible(
  host: ErrorDialogHost,
  parent: BrowserWindow | null,
  title: string,
  body: string,
  reveal: RestoreFocusDeps,
): Promise<void> {
  return revealedParent(parent, reveal).then((target) =>
    showErrorDialog(host, target, title, body),
  );
}

export function showMessageBoxOnceVisible(
  host: ErrorDialogHost,
  parent: BrowserWindow | null,
  options: MessageBoxOptions,
  reveal: RestoreFocusDeps,
): Promise<MessageBoxReturnValue> {
  return revealedParent(parent, reveal).then((target) => {
    getLogger('dialog').info(
      { event: 'desktop-prompt-shown', attached: target !== null, type: options.type },
      'showing a prompt',
    );
    flushDesktopLogger();
    return target === null ? host.showMessageBox(options) : host.showMessageBox(target, options);
  });
}
