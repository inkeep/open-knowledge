import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as actualTelemetryImpl from './telemetry-impl';

const setRecordingEnabled = vi.fn();

beforeEach(() => {
  vi.resetModules();
  setRecordingEnabled.mockClear();
  vi.doMock('./telemetry-impl', () => ({ ...actualTelemetryImpl, setRecordingEnabled }));
  vi.stubEnv('VITE_OTEL_ENABLED', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('./telemetry-impl');
});

test('waits for verified sign-in before loading tracing', async () => {
  const { setFrontendTelemetrySignedIn } = await import('./telemetry');
  await vi.dynamicImportSettled();
  expect(setRecordingEnabled).not.toHaveBeenCalled();
  setFrontendTelemetrySignedIn(true);
  await vi.dynamicImportSettled();
  expect(setRecordingEnabled).toHaveBeenLastCalledWith(true);
  setFrontendTelemetrySignedIn(false);
  expect(setRecordingEnabled).toHaveBeenLastCalledWith(false);
  setFrontendTelemetrySignedIn(true);
  expect(setRecordingEnabled).toHaveBeenLastCalledWith(true);
});

test('respects sign-out while the telemetry module is loading', async () => {
  const { setFrontendTelemetrySignedIn } = await import('./telemetry');
  setFrontendTelemetrySignedIn(true);
  setFrontendTelemetrySignedIn(false);
  await vi.dynamicImportSettled();
  expect(setRecordingEnabled).toHaveBeenCalledExactlyOnceWith(false);
});

test('does not load tracing for a signed-out account', async () => {
  const { setFrontendTelemetrySignedIn } = await import('./telemetry');
  setFrontendTelemetrySignedIn(false);
  await vi.dynamicImportSettled();
  expect(setRecordingEnabled).not.toHaveBeenCalled();
});

test('keeps tracing disabled after sign-in when configuration is absent', async () => {
  vi.stubEnv('VITE_OTEL_ENABLED', '');
  const { setFrontendTelemetrySignedIn } = await import('./telemetry');
  setFrontendTelemetrySignedIn(true);
  await vi.dynamicImportSettled();
  expect(setRecordingEnabled).not.toHaveBeenCalled();
});
