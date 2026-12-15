import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';

const DEVICE_SAVE_FAILED_IN_TAB = msg`Your edits could not be saved on this device. Keep this tab open and try again.`;

const DEVICE_SAVE_FAILED_IN_WINDOW = msg`Your edits could not be saved on this device. Try again before closing this window, or your unsaved edits will be lost.`;

export function deviceSaveFailedMessage(): MessageDescriptor {
  return window.okDesktop === undefined ? DEVICE_SAVE_FAILED_IN_TAB : DEVICE_SAVE_FAILED_IN_WINDOW;
}

export interface DeviceSaveFailure {
  readonly retry: () => void;
  readonly retrying: boolean;
}

export class DeviceReplayPending extends Error {
  readonly subscribe: (check: () => void) => () => void;

  constructor(subscribe: (check: () => void) => () => void) {
    super('Pending edits have not finished replaying');
    this.subscribe = subscribe;
  }
}

let failure: DeviceSaveFailure | AbortController | null = null;
const listeners = new Set<() => void>();

function publish(next: typeof failure): void {
  if (failure === next) return;
  if (failure instanceof AbortController) failure.abort();
  failure = next;
  for (const listener of listeners) listener();
}

function snapshot(): DeviceSaveFailure | null {
  return failure instanceof AbortController ? null : failure;
}

function subscribeDeviceSaveFailure(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function noteDeviceSaveFailed(retry: () => void): DeviceSaveFailure {
  const next = { retry, retrying: false };
  publish(next);
  return next;
}

export function noteDeviceSaveRetrying(): DeviceSaveFailure | null {
  if (failure === null || failure instanceof AbortController || failure.retrying) return null;
  const next = { retry: failure.retry, retrying: true };
  publish(next);
  return next;
}

export function beginDeviceReplayNotice(): AbortSignal {
  const notice = new AbortController();
  publish(notice);
  return notice.signal;
}

export function noteDeviceSaveSucceeded(): void {
  publish(null);
}

export function useDeviceSaveFailure(): DeviceSaveFailure | null {
  return useSyncExternalStore(subscribeDeviceSaveFailure, snapshot, snapshot);
}

registerBrainScopeReset(() => publish(null));
