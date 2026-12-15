import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { serveDeviceSkills } from './device-skills.test-helper';
import { resolveSkillMarkdownPath } from './skills-api';

type Refusal = Parameters<typeof publicApiErrorEnvelope>[0];

function refused(code: Refusal): Response {
  const refusal = publicApiErrorEnvelope(code, 'refused', { defined: true });
  return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
}

function probes(endpoint: ReturnType<typeof serveDeviceSkills>): string[] {
  return endpoint.requests.map(
    ({ url }) => `${url.pathname.split('/').at(-2)} ${url.searchParams.get('path')}`,
  );
}

function resolve() {
  return resolveSkillMarkdownPath({ scope: 'global', name: 'demo', stem: 'references/notes' });
}

test('prefers .md when the skill holds both extensions', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.get', (request) => ({
    path: new URL(request.url).searchParams.get('path') ?? '',
    text: 'x',
    etag: '"sha256-x"',
  }));

  expect(await resolve()).toEqual({ kind: 'path', path: 'references/notes.md' });
});

test('falls back to .mdx when only the .md probe misses', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.get', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return path === 'references/notes.md'
      ? refused('NOT_FOUND')
      : { path, text: 'x', etag: '"sha256-x"' };
  });

  expect(await resolve()).toEqual({ kind: 'path', path: 'references/notes.mdx' });
});

test('a confirmed miss on both extensions reports the reference as missing', async () => {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.get', () => refused('NOT_FOUND'));

  expect(await resolve()).toEqual({ kind: 'missing' });
  expect(probes(endpoint)).toEqual(['demo references/notes.md', 'demo references/notes.mdx']);
});

test.each([
  ['a server error', () => refused('SERVICE_UNAVAILABLE')],
  ['a refused request', () => refused('UNAUTHORIZED')],
  [
    'a failed connection',
    () => {
      throw new TypeError('Failed to fetch');
    },
  ],
])(
  '%s on the first probe reports the files as unavailable without probing .mdx',
  async (_label, respond) => {
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.files.get', respond);

    expect(await resolve()).toEqual({ kind: 'unavailable' });
    expect(probes(endpoint)).toEqual(['demo references/notes.md']);
  },
);
