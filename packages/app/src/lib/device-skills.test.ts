import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { callDeviceSkills } from './brain-api-fetch';
import { deviceSkill, hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';

test('a window with no local endpoint is told Global skills are unavailable and sends nothing', async () => {
  hideDeviceSkills();
  const answered = await callDeviceSkills('list');
  expect([answered.status, await answered.json()]).toEqual([
    501,
    expect.objectContaining({ type: 'urn:openknowledge:error:feature-disabled' }),
  ]);
});

test('the Global list reads the device route and answers Global rows', async () => {
  const endpoint = serveDeviceSkills([deviceSkill('pdf', { symlinkedHosts: ['claude'] })]);
  const answered = await callDeviceSkills('list');
  expect([answered.status, await answered.json()]).toEqual([
    200,
    expect.objectContaining({
      skills: [
        expect.objectContaining({
          scope: 'global',
          name: 'pdf',
          path: '.agents/skills/pdf/SKILL.md',
        }),
      ],
    }),
  ]);
  expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    'GET /v1/local/device/skills',
  ]);
});

test.each([
  { body: '' },
  { host: 'claude', frontmatter: { license: 'MIT' } },
  { frontmatter: { description: 'New' }, body: 'New text' },
  {
    frontmatter: { description: 'New' },
    body: 'New text',
    listChanges: { tags: { add: ['docs'] } },
  },
])('sends a partial Global skill edit through PATCH with %j', async (edit) => {
  const endpoint = serveDeviceSkills();
  const writes: unknown[] = [];
  endpoint.answerLocal('device.skills.update', async (request) => {
    writes.push(await request.json());
    return deviceSkill('pdf');
  });
  const response = await callDeviceSkills('update', { body: { name: 'pdf', ...edit } });
  expect(response.status).toBe(200);
  expect(writes).toEqual([edit]);
});

test('a file save sends the etag of the text the edit started from, and a file changed since is refused with nothing written', async () => {
  const endpoint = serveDeviceSkills();
  const saves: unknown[] = [];
  endpoint.answerLocal('device.skills.files.get', () => ({
    path: 'guide.md',
    text: '# Old\n',
    etag: '"sha256-old"',
  }));
  endpoint.answerLocal('device.skills.files.replace', async (request) => {
    saves.push(await request.json());
    const refusal = publicApiErrorEnvelope(
      'PRECONDITION_FAILED',
      'The file changed since it was read, so nothing was written.',
      undefined,
      { etag: '"sha256-new"' },
    );
    return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
  });
  const save = (base: string) =>
    callDeviceSkills('filePut', {
      body: { name: 'pdf', path: 'guide.md', content: '# Mine\n', base },
    });

  const stale = await save('# Older\n');
  expect([stale.status, saves]).toEqual([409, []]);

  const raced = await save('# Old\n');
  expect([raced.status, await raced.json(), saves]).toEqual([
    409,
    expect.objectContaining({ type: 'urn:openknowledge:error:concurrent-operation' }),
    [{ text: '# Mine\n', ifMatch: '"sha256-old"' }],
  ]);
});
