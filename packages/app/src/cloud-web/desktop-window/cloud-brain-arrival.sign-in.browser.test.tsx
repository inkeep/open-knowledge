import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { SignInAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001')),
} as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('signing in from that page waits for the browser, then reloads the window at the same brain, even with no brains on this computer', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('running');
    },
  });
  await screen.findByRole('heading', { name: "You're signed out" });
  const navigations = catchPageNavigations();

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));

  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
  expect(window.bridge.requests.signIn).toHaveLength(1);
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  await expect
    .poll(() => navigations.map((navigation) => navigation.navigationType))
    .toEqual(['reload']);
});

test('the menu bar Sign In… starts the same sign-in as the page button, without a click in the window', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  onTestFinished(() => answer.resolve({ kind: 'not-signed-in' }));
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('running');
    },
  });
  await screen.findByRole('heading', { name: "You're signed out" });
  const navigations = catchPageNavigations();

  window.sendMenuAction('sign-in');

  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
  expect(window.bridge.requests.signIn).toHaveLength(1);
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  await expect
    .poll(() => navigations.map((navigation) => navigation.navigationType))
    .toEqual(['reload']);
});

test("signing in from This Mac Home's notice for a synced folder takes the window to that folder's Cloud brain", async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-needs-sign-in', folder: '/Users/ada/Atlas', brain: TEAM_PLANS },
    },
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('running');
    },
  });
  const signIn = await screen.findByRole('button', {
    name: 'Sign in',
    description: /Atlas syncs with a cloud brain/,
  });
  const navigations = catchPageNavigations();

  await userEvent.click(signIn);

  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
  expect(window.bridge.requests.signIn).toHaveLength(1);
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  await expect.poll(() => navigations).toHaveLength(1);
  const [landing] = navigations;
  expect(landing?.navigationType).toBe('replace');
  const target = new URL(landing?.url ?? '');
  expect(target.pathname).toBe(`/cloud_brain/${TEAM_PLANS.brainId}`);
  expect(target.searchParams.get('server')).toBe(DESKTOP_CLOUD_SERVER);
});

test('sign-in keeps the browser sentence hidden until the background process is ready', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('connecting');
    },
  });
  await window.shownAt('/this-device/');

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(screen.queryByText('Continue in your browser to sign in')).toBeNull();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();

  window.endpoint.setBackgroundHostStatus('running');
  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
  answer.resolve({ kind: 'not-signed-in' });
});

test('the signed-out brain page keeps the browser sentence hidden until the background process is ready', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  onTestFinished(() => answer.resolve({ kind: 'not-signed-in' }));
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('connecting');
    },
  });
  await screen.findByRole('heading', { name: "You're signed out" });

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  expect(screen.queryByText('Continue in your browser to sign in')).toBeNull();
  expect(screen.getByText('Sign in to continue')).toBeTruthy();

  window.endpoint.setBackgroundHostStatus('running');
  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
});

test('the notice for a synced folder keeps the browser sentence hidden until the background process is ready', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  onTestFinished(() => answer.resolve({ kind: 'not-signed-in' }));
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-needs-sign-in', folder: '/Users/ada/Atlas', brain: TEAM_PLANS },
    },
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('connecting');
    },
  });
  const signIn = await screen.findByRole('button', {
    name: 'Sign in',
    description: /Atlas syncs with a cloud brain/,
  });

  await userEvent.click(signIn);
  expect(
    screen.getByRole('button', { name: 'Cancel', description: /Atlas syncs with a cloud brain/ }),
  ).toBeTruthy();
  expect(screen.queryByText('Continue in your browser to sign in')).toBeNull();

  window.endpoint.setBackgroundHostStatus('running');
  expect(await screen.findByText('Continue in your browser to sign in')).toBeTruthy();
});
