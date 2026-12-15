import { expect, test } from 'vitest';
import { serveDeviceSkills } from './device-skills.test-helper';
import { deleteSkillFile } from './skills-api';

test('a Global file delete names the skill and the file to the device route', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.delete', () => ({
    path: 'references/new.md',
    existed: true,
  }));

  const result = await deleteSkillFile({
    scope: 'global',
    name: 'demo',
    path: 'references/new.md',
  });

  expect(result).toEqual({ ok: true, existed: true });
  expect(
    endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}${url.search}`),
  ).toEqual(['DELETE /v1/local/device/skills/demo/files?path=references%2Fnew.md']);
});
