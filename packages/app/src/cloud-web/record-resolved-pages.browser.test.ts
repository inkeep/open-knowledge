import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { LocalDiagnosticEntry } from '@/lib/local-diagnostics/diagnostic-entry';
import { localDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { recordResolvedPages } from './record-resolved-pages';
import { workspaceHomePath, workspaceSettingsPath } from './shell-paths';

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

function testRouter() {
  const root = createRootRoute();
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: '/~/account/diagnostics' }),
    createRoute({ getParentRoute: () => root, path: '/$workspace' }),
    createRoute({ getParentRoute: () => root, path: '/$workspace/~/settings/$section' }),
    createRoute({ getParentRoute: () => root, path: '/$workspace/$brain/' }),
  ]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/~/account/diagnostics'] }),
    trailingSlash: 'preserve',
  });
}

test('each page shown is recorded by its screen and route kind, without workspace or brain names', async () => {
  const router = testRouter();
  const stop = recordResolvedPages(router);
  try {
    await router.load();
    await router.navigate({ to: workspaceHomePath('acme-quarterly') });
    await router.navigate({ to: workspaceSettingsPath('acme-quarterly', 'general') });
    await router.navigate({ to: '/acme-quarterly/Quarterly-Secret-brain/' });
  } finally {
    stop();
  }

  const text = await (await localDiagnosticRecording.export()).text();
  const pages = (JSON.parse(text) as { entries: LocalDiagnosticEntry[] }).entries.filter(
    (entry) => entry.kind === 'page',
  );

  expect(pages).toEqual([
    expect.objectContaining({ screen: '/~/account/diagnostics', route: '/project' }),
    expect.objectContaining({ route: '/workspace' }),
    expect.objectContaining({ route: '/workspace/settings' }),
    expect.objectContaining({ screen: '/$workspace/$project/', route: '/project' }),
  ]);
  expect(text).not.toMatch(/Quarterly|acme/);
});
