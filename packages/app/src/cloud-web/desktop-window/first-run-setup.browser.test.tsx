import type {
  OkDesktopBridge,
  OkMcpWiringShowPayload,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { installMcpConsentListener } from '@/lib/mcp-consent-store';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';

const FIRST_RUN: OkMcpWiringShowPayload = {
  origin: 'first-run',
  detectedEditors: [],
  pathInstall: { shellDetected: true, rcFilesToTouch: ['~/.zshrc'], alreadyInstalled: false },
  globalSkills: [],
};

function setupBridge(offered = true) {
  const listeners = new Set<(payload: OkMcpWiringShowPayload) => void>();
  let readySignals = 0;
  const offer = () => {
    for (const listener of listeners) listener(FIRST_RUN);
  };
  const mcpWiring: OkDesktopBridge['mcpWiring'] = {
    onShow: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signalReady: () => {
      readySignals += 1;
      if (offered) offer();
    },
    confirm: async () => ({ ok: true }),
    skip: async () => ({ ok: true }),
    reconfigure: async () => false,
  };
  return {
    mcpWiring,
    beforeStart: () => {
      const uninstall = installMcpConsentListener({ bridge: window.okDesktop });
      onTestFinished(() => uninstall?.());
    },
    readySignals: () => readySignals,
    offer,
  };
}

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a main window offered first-run setup shows the dialog on Home', async () => {
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  expect(screen.getByTestId('mcp-consent-add')).toBeTruthy();
});

test('a ready window shows no setup dialog until it is offered one', async () => {
  const setup = setupBridge(false);
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.poll(setup.readySignals).toBe(1);
  expect(screen.getByRole('button', { name: /^Open file/ })).toBeTruthy();
  expect(screen.queryByRole('alertdialog')).toBeNull();

  setup.offer();

  await expect.element(page.getByRole('alertdialog')).toBeVisible();
});

test('moving from Home to a brain keeps the setup choices and signals ready only once', async () => {
  serveBrainToThePage();
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('The fixture brain ID is invalid.');
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  const dialog = screen.getByRole('alertdialog');
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe('true');
  await userEvent.click(screen.getByTestId('mcp-consent-path-checkbox'));
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe(
    'false',
  );

  desktop.bridge.sendTarget({ kind: 'brain', brain: { host: 'device', brainId } });

  await desktop.shownAt(`/this-device/${brainId}/`);
  await expect.poll(() => document.querySelector('[data-app-shell]')).not.toBeNull();
  expect(setup.readySignals()).toBe(1);
  expect(screen.getByRole('alertdialog')).toBe(dialog);
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe(
    'false',
  );
});

test('a lone-file window signals ready and shows the setup it is offered', async () => {
  serveBrainToThePage();
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: BRAIN_SERVER,
      documentName: 'note',
      fileName: 'note.md',
      path: '/Users/ada/note.md',
    },
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/lone_file');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  expect(setup.readySignals()).toBe(1);
});
