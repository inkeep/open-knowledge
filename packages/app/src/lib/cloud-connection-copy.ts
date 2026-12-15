import { msg, t } from '@lingui/core/macro';
import { getControlPlane } from './brain-capabilities';

export const CLOUD_DISCONNECT_NOTICE_MS = 20_000;

export function isCloudBrain(): boolean {
  return getControlPlane().kind === 'cloud';
}

export const BRAIN_SETUP_UNAVAILABLE_MESSAGE = msg`Available when setup finishes.`;

export const BRAIN_SETUP_STARTS_MESSAGE = msg`Starts once setup finishes.`;

export function brainSetupUnavailableCopy(): string {
  return t(BRAIN_SETUP_UNAVAILABLE_MESSAGE);
}

export function cloudCreateOfflineCopy(): string {
  return t`You're offline or can't reach the cloud. Reconnect to create files or folders.`;
}

export const CLOUD_UNAVAILABLE_OFFLINE_MESSAGE = msg`Not available offline. This will load when you reconnect.`;

export function cloudUnavailableOfflineCopy(): string {
  return t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE);
}

export const CLOUD_ACCOUNT_DELETED_MESSAGE = msg`This account was deleted. Reactivate it from OpenKnowledge in a browser, then sign in again.`;

export function cloudAccountDeletedCopy(): string {
  return t(CLOUD_ACCOUNT_DELETED_MESSAGE);
}

export function cloudActionOfflineCopy(): string {
  return t`You're offline or can't reach the cloud. Reconnect and try again.`;
}
