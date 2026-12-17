import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from './brain-scope';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { deviceSkill, hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';
import { setServerSkillMoves } from './server-skill-moves';
import answers from './skill-write-answers.json';
import {
  deleteSkillFile,
  loadSkillFileText,
  moveSkillScope,
  reimportSkillsBulk,
  renameSkillFile,
  resolveSkillRef,
  SkillsListResponseSchema,
  skillMoveMayHaveApplied,
  writeSkillFile,
} from './skills-api';

const brain = vi.hoisted(() => ({ callBrainSkills: vi.fn() }));
const local = vi.hoisted(() => ({ connectLocalApi: vi.fn() }));

vi.mock('@/lib/local-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/local-api-client')>()),
  connectLocalApi: local.connectLocalApi,
}));

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: brain.callBrainSkills,
}));

const BRAIN_ID = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
const CLOUD_SERVER = parseCloudServer('https://cloud.test');

const COMPANION = {
  size: 6,
  digest: 'sha256:abc',
  downloadPath: '/.agents/skills/demo/assets/logo.svg',
};

afterEach(() => {
  vi.unstubAllGlobals();
  brain.callBrainSkills.mockReset();
  local.connectLocalApi.mockReset();
});

function serverAnswers(body: object, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(body, { status }))),
  );
  brain.callBrainSkills.mockImplementation(() => Promise.resolve(Response.json(body, { status })));
}

function read(path: string) {
  return loadSkillFileText({ scope: 'project', name: 'demo', path });
}

function brainHasSkillNamed(name: string, sent: string[]) {
  brain.callBrainSkills.mockImplementation(
    async (operation: string, { query }: { query?: Record<string, string> } = {}) => {
      sent.push(`brain ${operation}`);
      if (operation === 'resolveRef' && query?.ref === name)
        return Response.json({
          kind: 'local',
          scope: 'project',
          name,
          dir: `.agents/skills/${name}`,
        });
      return Response.json({ results: [], updated: 0, upToDate: 0, failed: 0 });
    },
  );
}

test('updating Global skills from their source updates the Global skill, not the brain skill of the same name', async () => {
  vi.stubGlobal('window', new EventTarget());
  const sent: string[] = [];
  brainHasSkillNamed('notes', sent);
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.reimport', () => ({
    ...deviceSkill('notes', {
      origin: {
        source: 'owner/repo',
        publisher: null,
        skill: null,
        marketplaceUrl: null,
        importedAt: '2026-12-06T00:00:00.000Z',
        autoUpdate: null,
      },
    }),
    updated: true,
    source: 'owner/repo',
  }));

  expect(await reimportSkillsBulk({ names: ['notes'], scope: 'global' })).toMatchObject({
    ok: true,
    updated: 1,
    results: [{ requested: 'notes', status: 'updated', source: 'owner/repo' }],
  });
  expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    'POST /v1/local/device/skills/notes/reimport',
  ]);
  expect(sent).toEqual([]);
});

test('updating Global skills with no local server refuses instead of touching the brain', async () => {
  vi.stubGlobal('window', new EventTarget());
  const sent: string[] = [];
  brainHasSkillNamed('notes', sent);
  local.connectLocalApi.mockResolvedValue(undefined);

  expect(await reimportSkillsBulk({ names: ['notes'], scope: 'global' })).toEqual({
    ok: false,
    error: 'This action is unavailable on this server',
  });
  expect(sent).toEqual([]);
});

test('a link inside a Global skill resolves to the Global skill before a brain skill of the same name', async () => {
  const sent: string[] = [];
  brainHasSkillNamed('notes', sent);
  serveDeviceSkills().answerLocal('device.skills.get', () =>
    deviceSkill('notes', { path: '.claude/skills/notes/SKILL.md' }),
  );

  expect(await resolveSkillRef({ ref: 'notes', scope: 'global', from: 'other' })).toEqual({
    ok: true,
    kind: 'local',
    scope: 'global',
    name: 'notes',
    dir: '.claude/skills/notes',
  });
  expect(sent).toEqual([]);
});

test('a link inside a Global skill to a name only the brain has resolves to the brain skill', async () => {
  const sent: string[] = [];
  brainHasSkillNamed('notes', sent);
  serveDeviceSkills().answerLocal('device.skills.get', () => {
    const refusal = publicApiErrorEnvelope('NOT_FOUND', 'Skill not found.');
    return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
  });

  expect(await resolveSkillRef({ ref: 'notes', scope: 'global', from: 'other' })).toEqual({
    ok: true,
    kind: 'local',
    scope: 'project',
    name: 'notes',
    dir: '.agents/skills/notes',
  });
});

test('a stored companion returned with its text is not withheld', async () => {
  serverAnswers({ path: 'assets/logo.svg', kind: 'file', text: '<svg/>', asset: COMPANION });

  expect(await read('assets/logo.svg')).toEqual({ ok: true, text: '<svg/>' });
});

test('a stored companion returned without its text is withheld', async () => {
  serverAnswers({ path: 'assets/logo.svg', kind: 'file', text: '', asset: COMPANION });

  expect(await read('assets/logo.svg')).toEqual({
    ok: true,
    text: '',
    storedFile: { assetPath: '.agents/skills/demo/assets/logo.svg' },
  });
});

test('a withheld companion whose name the server encodes keeps its brain path', async () => {
  serverAnswers({
    path: 'assets/my logo.png',
    kind: 'file',
    text: '',
    asset: { ...COMPANION, downloadPath: '/.agents/skills/demo/assets/my%20logo.png' },
  });

  expect(await read('assets/my logo.png')).toEqual({
    ok: true,
    text: '',
    storedFile: { assetPath: '.agents/skills/demo/assets/my logo.png' },
  });
});

test('an empty stored companion opens as empty text, not as a stored file', async () => {
  serverAnswers({
    path: 'assets/logo.svg',
    kind: 'file',
    text: '',
    asset: {
      ...COMPANION,
      size: 0,
      digest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
  });

  expect(await read('assets/logo.svg')).toEqual({ ok: true, text: '' });
});

test('an empty file that is not a stored companion is not withheld', async () => {
  serverAnswers({ path: 'references/notes.md', kind: 'reference', text: '' });

  expect(await read('references/notes.md')).toEqual({ ok: true, text: '' });
});

test.each([408, 409, 502, 504])(
  'skill file deletion reports an uncertain outcome only for a lost answer (%i)',
  async (status) => {
    brain.callBrainSkills.mockResolvedValueOnce(Response.json({}, { status }));
    expect(await deleteSkillFile({ scope: 'project', name: 'demo', path: 'a.md' })).toMatchObject({
      ok: false,
      unconfirmed: status !== 409,
    });
  },
);

test('a delete that committed before its receipt failed still removes the file', async () => {
  vi.stubGlobal('window', new EventTarget());
  serverAnswers({ committed: true }, 503);
  expect(await deleteSkillFile({ scope: 'project', name: 'demo', path: 'a.md' })).toMatchObject({
    ok: true,
    existed: true,
  });
});

test('a dropped connection leaves a skill file delete unconfirmed', async () => {
  brain.callBrainSkills.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  expect(await deleteSkillFile({ scope: 'project', name: 'demo', path: 'a.md' })).toMatchObject({
    ok: false,
    unconfirmed: true,
  });
});

test('a save that did not reach the transport reports it was unsent', async () => {
  brain.callBrainSkills.mockRejectedValueOnce(publicApiCallNotSent(new Error('Offline')));
  expect(await save()).toMatchObject({ ok: false, unsent: true });
});

test('a rename that did not reach the transport reports it was unsent', async () => {
  brain.callBrainSkills.mockRejectedValueOnce(publicApiCallNotSent(new Error('Offline')));
  expect(
    await renameSkillFile({ scope: 'project', name: 'demo', from: 'a.md', to: 'b.md' }),
  ).toMatchObject({ ok: false, unsent: true });
});

function save() {
  return writeSkillFile({
    scope: 'project',
    name: 'demo',
    path: 'scripts/capture.mjs',
    content: 'console.log("two");\n',
    base: 'console.log("one");\n',
  });
}

test('a save refused because the file changed reports a conflict', async () => {
  serverAnswers(answers.conflict.body, answers.conflict.status);

  expect(await save()).toEqual({
    ok: false,
    error: answers.conflict.body.title,
    conflict: true,
  });
});

test('a project create refused because the file exists reports it exists', async () => {
  serverAnswers(answers.exists.body, answers.exists.status);

  expect(
    await writeSkillFile({
      scope: 'project',
      name: 'demo',
      path: 'references/notes.md',
      content: '# notes\n',
      createOnly: true,
    }),
  ).toEqual({ ok: false, error: answers.exists.body.title, exists: true });
});

test('a global create refused because the file exists reports it exists', async () => {
  const endpoint = serveDeviceSkills();
  const sent: unknown[] = [];
  endpoint.answerLocal('device.skills.files.replace', async (request) => {
    sent.push(await request.json());
    const refusal = publicApiErrorEnvelope(
      'PRECONDITION_FAILED',
      'The file already exists, so nothing was written.',
      undefined,
      { etag: '"sha256-there"' },
    );
    return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
  });

  expect(
    await writeSkillFile({
      scope: 'global',
      name: 'demo',
      path: 'references/notes.md',
      content: '# notes\n',
      createOnly: true,
    }),
  ).toEqual({
    ok: false,
    error: 'A file named references/notes.md already exists in this skill.',
    exists: true,
  });
  expect(sent).toEqual([{ text: '# notes\n', ifNoneMatch: '*' }]);
});

test('the same problem type at a retryable status is not a conflict', async () => {
  serverAnswers({ type: 'urn:openknowledge:error:concurrent-operation', title: 'busy' }, 503);

  expect(await save()).toEqual({ ok: false, error: 'busy' });
});

test('a skill move to Global that is out when the brain changes reads as possibly applied', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  const endpoint = createLocalEndpointStandIn();
  onTestFinished(hideDeviceSkills);
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: (url, init) => {
        const { signal } = init;
        return Promise.race([
          endpoint.inputs.fetch(url, init),
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        ]);
      },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-1',
      brainId: BRAIN_ID,
    },
    name: 'Field notes',
  });
  const moveSent = Promise.withResolvers<unknown>();
  endpoint.answerLocal('device.skills.moveScope', async (request) => {
    moveSent.resolve({ path: new URL(request.url).pathname, ...(await request.json()) });
    return new Promise<Response>(() => {});
  });

  const moving = moveSkillScope({ name: 'demo', fromScope: 'project', toScope: 'global' });
  expect(await moveSent.promise).toEqual({
    path: '/v1/local/device/skills/demo/move-scope',
    brainId: BRAIN_ID,
    fromScope: 'brain',
    toScope: 'global',
  });
  switchBrainScope({ brainPath: '/projects/another-brain' });
  const result = await moving;

  expect(result).toMatchObject({ ok: false, cut: 'in-flight' });
  expect(skillMoveMayHaveApplied(result)).toBe(true);
});

test('a server skill move whose brain changes while its client loads sends nothing to either brain', async () => {
  setServerSkillMoves(true);
  const actual =
    await vi.importActual<typeof import('@/lib/local-api-client')>('@/lib/local-api-client');
  await import('@inkeep/openknowledge-core/local-api');
  local.connectLocalApi.mockImplementation((options) => actual.connectLocalApi(options));
  onTestFinished(() => {
    setServerSkillMoves(false);
    switchBrainScope({ brainPath: null });
  });
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'http://localhost:5173', protocol: 'http:', pathname: '/' },
    }),
  );
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0));
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      init.signal?.throwIfAborted();
      sent.push(String(input instanceof Request ? input.url : input));
      return Response.json({ path: '.agents/skills/demo' });
    }),
  );

  const moving = moveSkillScope({ name: 'demo', fromScope: 'project', toScope: 'global' });
  switchBrainScope({ brainPath: '/projects/another-brain' });
  const result = await moving;

  expect(sent).toEqual([]);
  expect(result.ok).toBe(false);
});

test('a listed skill from a server that leaves unrecorded origin and plugin keys out reads them as null', () => {
  const listed = (entry: object) =>
    SkillsListResponseSchema.parse({
      skills: [
        {
          name: 'demo',
          scope: 'project',
          path: '.agents/skills/demo/SKILL.md',
          installed: true,
          hosts: ['agents'],
          ...entry,
        },
      ],
      truncated: false,
    }).skills[0];

  expect(
    listed({ origin: { source: 'acme/tools', importedAt: '2026-10-01T00:00:00.000Z' } })?.origin,
  ).toEqual({
    source: 'acme/tools',
    publisher: null,
    skill: null,
    importedAt: '2026-10-01T00:00:00.000Z',
    autoUpdate: null,
  });
  expect(
    listed({ plugin: { name: 'tools', marketplace: 'market', provider: 'claude' } })?.plugin,
  ).toEqual({ name: 'tools', marketplace: 'market', provider: 'claude', url: null });
});
