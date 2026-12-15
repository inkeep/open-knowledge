import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { expect, test } from './_helpers';
import { resetWorkerConfig } from './_helpers/worker-config.ts';

const CONFIG_WITH_LINKS_HIDDEN = 'validation:\n  links: off\n';

test.describe.configure({ mode: 'serial' });

test.afterEach(async ({ workerServer }) => {
  await resetWorkerConfig(workerServer, 'project');
});

function settingsUrl(baseURL: string): string {
  return `${baseURL}/v1/brains/local/settings`;
}

async function brokenLinksEntry(baseURL: string): Promise<unknown> {
  const response = await fetch(settingsUrl(baseURL), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  if (!response.ok) throw new Error(`The settings read answered ${response.status}`);
  const answer: unknown = await response.json();
  if (typeof answer !== 'object' || answer === null || !('settings' in answer)) return undefined;
  const { settings } = answer;
  if (typeof settings !== 'object' || settings === null) return undefined;
  return Object.getOwnPropertyDescriptor(settings, 'validation.links')?.value;
}

test('a config-changing test writes a brain setting', async ({ workerServer }) => {
  const configDir = join(workerServer.contentDir, '.openknowledge');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.yml'), CONFIG_WITH_LINKS_HIDDEN, 'utf8');
  await expect
    .poll(() => brokenLinksEntry(workerServer.baseURL))
    .toMatchObject({ value: 'off', source: 'chosen' });
});

test('the next test starts with default brain settings', async ({ workerServer }) => {
  expect(await brokenLinksEntry(workerServer.baseURL)).toMatchObject({
    value: 'on',
    source: 'default',
  });
  const changed = await fetch(settingsUrl(workerServer.baseURL), {
    method: 'PATCH',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ set: { 'validation.links': 'off' } }),
  });
  expect(changed.status).toBe(200);
  await expect
    .poll(
      () =>
        parseDocument(
          readFileSync(join(workerServer.contentDir, '.openknowledge/config.yml'), 'utf8'),
        ).toJSON()?.validation?.links,
    )
    .toBe('off');
});
