import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { useDetailedDiagnosticsProvider } from './detailed-diagnostics-provider';
import { localDiagnosticRecording } from './local-diagnostics/recorder';

let uninstall: () => void = () => {};

afterEach(async () => {
  cleanup();
  act(() => uninstall());
  uninstall = () => {};
  await chooseRecording(true);
  await localDiagnosticRecording.clear();
});

test('the recorder offers itself to bug reports only while it is installed and switched on', async () => {
  await chooseRecording(true);
  const { result } = renderHook(() => useDetailedDiagnosticsProvider());
  expect(result.current).toBeNull();

  act(() => {
    uninstall = installBrowserRecorder();
  });
  expect(result.current).toBe(localDiagnosticRecording);

  await act(async () => {
    await chooseRecording(false);
  });
  expect(result.current).toBeNull();

  await act(async () => {
    await chooseRecording(true);
  });
  expect(result.current).toBe(localDiagnosticRecording);

  act(() => uninstall());
  uninstall = () => {};
  expect(result.current).toBeNull();
});

test('a recorder installed while switched off is not offered', async () => {
  await chooseRecording(false);
  act(() => {
    uninstall = installBrowserRecorder();
  });
  const { result } = renderHook(() => useDetailedDiagnosticsProvider());

  expect(result.current).toBeNull();
});
