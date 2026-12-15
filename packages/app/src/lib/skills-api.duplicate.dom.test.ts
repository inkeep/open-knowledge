import { describe, expect, test } from 'vitest';
import { deviceSkill, serveDeviceSkills } from './device-skills.test-helper';
import { duplicateSkill } from './skills-api';

describe('duplicateSkill', () => {
  test('requests a server-side complete bundle copy under the next available name', async () => {
    const endpoint = serveDeviceSkills();
    const sent: unknown[] = [];
    endpoint.answerLocal('device.skills.duplicate', async (request) => {
      sent.push(await request.json());
      return { skill: deviceSkill('example-copy-2') };
    });

    const result = await duplicateSkill({
      scope: 'global',
      name: 'example',
      existingNames: new Set(['example', 'example-copy']),
    });

    expect(result).toEqual({ ok: true, name: 'example-copy-2' });
    expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      'POST /v1/local/device/skills/example/duplicate',
    ]);
    expect(sent).toEqual([{ toName: 'example-copy-2' }]);
  });
});
