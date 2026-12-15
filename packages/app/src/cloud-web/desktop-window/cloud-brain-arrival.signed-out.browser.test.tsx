import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId(BRAIN_ID)),
} as const;
const AT_TEAM_PLANS = `/cloud_brain/${BRAIN_ID}`;

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function signedOutThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
}

function cloudCallsThrough(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .filter((request) => !request.url.pathname.startsWith('/v1/local/'))
    .map((request) => `${request.method} ${request.url.pathname}`);
}

test('a window opened for a Cloud brain while signed out shows the signed-out page at that brain, names nothing, and keeps the brain as its place', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: TEAM_PLANS,
      destination: { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') },
    },
    prepare: signedOutThisComputer,
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', { name: "You're signed out" });
  await expect.poll(() => document.activeElement).toBe(heading);
  expect(screen.getByText('Sign in to continue')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  expect(cloudCallsThrough(window.endpoint)).toEqual([]);
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test('a running window handed a Cloud brain while signed out moves to the signed-out page at that brain', async () => {
  const window = await openDesktopWindow({ windowKind: 'main', prepare: signedOutThisComputer });
  await window.shownAt('/this-device/');

  const handed = window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS });

  await window.shownAt(AT_TEAM_PLANS);
  expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeTruthy();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({
      view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS },
      toasts: null,
      settled: handed,
    });
});

test('a target sent while the window is still taking its start target is followed once the window can', async () => {
  let sendTarget: (() => void) | null = null;
  let startTargetsTakenWhenSent: number | null = null;
  const window = await openDesktopWindow({
    windowKind: 'main',
    beforeStart: (bridge) => {
      sendTarget = () => {
        startTargetsTakenWhenSent = bridge.requests.startTargetTaken;
        bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS });
      };
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => {
        sendTarget?.();
        sendTarget = null;
        return { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER };
      });
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  expect(startTargetsTakenWhenSent).toBe(1);
  expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeTruthy();
});
