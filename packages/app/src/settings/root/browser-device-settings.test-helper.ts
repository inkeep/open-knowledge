import { expect, onTestFinished, vi } from 'vitest';
import { installLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-recorder';
import { browserDeviceSettings } from './browser-device-settings';

export const installBrowserRecorder = () =>
  installLocalDiagnosticRecorder(browserDeviceSettings.follow);
export const chooseRecording = (value: boolean) =>
  browserDeviceSettings.place.client.change({ set: { 'diagnostics.record': value } }, false);
export const resetRecordingChoice = () =>
  browserDeviceSettings.place.client.change({ reset: ['diagnostics.record'] }, false);

export async function refuseProfileReads() {
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.srcdoc = '<html lang="en"></html>';
  const loaded = new Promise<void>((resolve) =>
    frame.addEventListener('load', () => resolve(), { once: true }),
  );
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  await loaded;
  const blocked = frame.contentWindow;
  if (blocked === null) throw new Error('The opaque-origin frame did not load.');
  expect(() => blocked.localStorage).toThrow();
  const get = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    return key === 'ok-device-setting-diagnostics.record'
      ? blocked.localStorage.getItem(key)
      : get.call(this, key);
  });
}

export async function peerSaves(value: string) {
  const received = Promise.withResolvers<void>();
  const listener = (event: StorageEvent) => {
    if (event.key === 'ok-device-setting-diagnostics.record' && event.newValue === value)
      received.resolve();
  };
  window.addEventListener('storage', listener);
  onTestFinished(() => window.removeEventListener('storage', listener));
  const peer = document.createElement('iframe');
  document.body.append(peer);
  onTestFinished(() => peer.remove());
  if (peer.contentWindow === null) throw new Error('Missing peer window');
  peer.contentWindow.localStorage.setItem('ok-device-setting-diagnostics.record', value);
  await received.promise;
}
