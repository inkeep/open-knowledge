import { describe, expect, it } from 'vitest';
import {
  noticeCloseIsConfirm,
  resolveUninstallWindowTheme,
  uninstallPageUrl,
} from '../../src/main/uninstall-window.ts';

describe('noticeCloseIsConfirm', () => {
  it('closing a one-button acknowledgement (no cancelLabel) confirms it', () => {
    expect(noticeCloseIsConfirm({})).toBe(true);
    expect(noticeCloseIsConfirm({ cancelLabel: undefined })).toBe(true);
  });

  it('closing a two-button question (has cancelLabel) cancels it', () => {
    expect(noticeCloseIsConfirm({ cancelLabel: 'Cancel' })).toBe(false);
  });
});

describe('resolveUninstallWindowTheme', () => {
  it('follows the theme main already resolved for the app', () => {
    expect(resolveUninstallWindowTheme(true)).toBe('dark');
    expect(resolveUninstallWindowTheme(false)).toBe('light');
  });
});

describe('uninstallPageUrl', () => {
  it('addresses the uninstall page at the app’s address with the theme main resolved', () => {
    expect(uninstallPageUrl('dark')).toBe('ok-app://localhost/uninstall.html?theme=dark');
    expect(uninstallPageUrl('light')).toBe('ok-app://localhost/uninstall.html?theme=light');
  });

  it('carries the locale the result window was handed', () => {
    expect(uninstallPageUrl('light', 'pt-BR')).toBe(
      'ok-app://localhost/uninstall.html?theme=light&locale=pt-BR',
    );
  });
});
