import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { readListedDocumentNames } from '../../../brain-listing.test-helper.ts';
import { documentContentUrl } from '../document-reads.ts';
import { test, type WorkerServer } from '../fixtures.ts';
import { REUSE_SOCKET_ENV } from './lease-protocol.ts';
import { CASE_SERVER_ANNOTATION } from './reuse-run.test-helper.ts';
import { connectLeaseClient } from './supervisor-socket.ts';

const STORAGE_PROBE_KEY = 'ok-reuse-probe';
const CREATED_PAGE = 'reuse-created.md';
const CREATED_FOLDER_PAGE = 'sidebar-folder/reuse-created-inside.md';
const NESTED_FIXTURE = 'sidebar-folder/nested-doc.md';
const BRAIN_SETTINGS_FILE = ['.openknowledge', 'config.yml'] as const;
const leavesStateTest = test.extend({
  workerContent: async ({ workerServer: _server }, use) => {
    await use({ watchRequestContext: () => {} });
  },
});

function listedDocumentPaths(server: WorkerServer): Promise<string[]> {
  return readListedDocumentNames(server.baseURL);
}

test('a leased worker server serves the app', async ({ page, workerServer }) => {
  test.info().annotations.push({ type: CASE_SERVER_ANNOTATION, description: workerServer.baseURL });
  await page.goto(`${workerServer.baseURL}/`);
  await expect(page.getByRole('treeitem', { name: 'test-doc.md', exact: true })).toBeVisible();
});

leavesStateTest(
  'a run leaves settings, content, agent state and browser storage behind',
  async ({ page, workerServer, api }) => {
    test
      .info()
      .annotations.push({ type: CASE_SERVER_ANNOTATION, description: workerServer.baseURL });
    const brainSettingsChange = await fetch(`${workerServer.baseURL}/v1/brains/local/settings`, {
      method: 'PATCH',
      headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
      body: JSON.stringify({ set: { 'content.attachmentFolderPath': '/assets' } }),
    });
    expect(brainSettingsChange.status).toBe(200);
    expect(existsSync(join(workerServer.contentDir, ...BRAIN_SETTINGS_FILE))).toBe(true);
    await api.createPage(CREATED_PAGE);
    await api.writeAsAgent(CREATED_PAGE, '# left by an earlier run\n', {
      agentId: 'reuse-probe',
      agentName: 'Reuse probe',
    });
    await api.replaceDoc('test-doc.md', 'edited by an earlier run\n');
    await api.createPage(CREATED_FOLDER_PAGE);
    await api.replaceDoc(NESTED_FIXTURE, 'edited by an earlier run\n');
    await page.goto(`${workerServer.baseURL}/`);
    await page.evaluate(
      (key) => localStorage.setItem(key, 'from an earlier run'),
      STORAGE_PROBE_KEY,
    );
    expect(await listedDocumentPaths(workerServer)).toEqual(
      expect.arrayContaining([CREATED_PAGE, CREATED_FOLDER_PAGE]),
    );
  },
);

test('a later run finds none of an earlier run’s settings, content or browser storage', async ({
  page,
  workerServer,
}) => {
  test.info().annotations.push({ type: CASE_SERVER_ANNOTATION, description: workerServer.baseURL });
  expect(existsSync(join(workerServer.contentDir, ...BRAIN_SETTINGS_FILE))).toBe(false);
  const brainSettings = (await (
    await fetch(`${workerServer.baseURL}/v1/brains/local/settings`, {
      headers: { 'openknowledge-connection-type': 'browser' },
    })
  ).json()) as { settings: Record<string, { source: string }> };
  expect(
    Object.values(brainSettings.settings).map(({ source }) => source),
    'brain settings',
  ).toEqual(['default', 'default']);
  const pages = await listedDocumentPaths(workerServer);
  expect(pages).toContain(NESTED_FIXTURE);
  expect(pages).not.toContain(CREATED_PAGE);
  expect(pages).not.toContain(CREATED_FOLDER_PAGE);
  await page.goto(`${workerServer.baseURL}/`);
  await expect(page.getByRole('treeitem', { name: 'test-doc.md', exact: true })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: CREATED_PAGE })).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_PROBE_KEY)).toBeNull();
  for (const path of ['test-doc.md', NESTED_FIXTURE]) {
    const response = await fetch(documentContentUrl(path, workerServer.baseURL), {
      headers: { 'openknowledge-connection-type': 'browser' },
    });
    expect(((await response.json()) as { content: string }).content, path).toBe('');
  }
});

test('a run leaves server state that no reset can account for', async ({ workerServer }) => {
  test.info().annotations.push({ type: CASE_SERVER_ANNOTATION, description: workerServer.baseURL });
  writeFileSync(
    join(workerServer.contentDir, '.openknowledge', 'local', 'unrecognised-state.json'),
    '{}\n',
  );
});

test('the supervisor shuts down while a test holds its lease', async ({ workerServer }) => {
  const socketPath = process.env[REUSE_SOCKET_ENV];
  if (socketPath === undefined) throw new Error(`${REUSE_SOCKET_ENV} is required`);
  expect((await fetch(`${workerServer.baseURL}/v1/brains/local/bootstrap`)).status).toBe(200);
  const client = await connectLeaseClient(socketPath, 5_000);
  try {
    await client.shutdown(60_000);
  } finally {
    client.close();
  }
  const supervisorState = async () => {
    try {
      (await connectLeaseClient(socketPath, 1_000)).close();
      return 'serving';
    } catch {
      return 'gone';
    }
  };
  await expect.poll(supervisorState).toBe('gone');
});

test('a later test of the run whose supervisor shut down', async ({ workerServer }) => {
  test.info().annotations.push({ type: CASE_SERVER_ANNOTATION, description: workerServer.baseURL });
});
