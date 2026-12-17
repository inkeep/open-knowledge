import { describe, expect, test } from 'vitest';
import { parseCloudBrainUrl } from './cloud-brain-url.ts';
import { buildOpenInDesktopLink, parseCloudPageLink } from './cloud-desktop-link.ts';
import { storedDocumentPath } from './document-path.ts';

const PROJECT = 'https://app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555';
const BRAIN = 'https://app.openknowledge.com/brains/11111111-2222-3333-4444-555555555555';
const at = storedDocumentPath;

describe('Cloud Desktop destination transport', () => {
  test('does not emit an oversized or lossy UTF-16 destination', () => {
    expect(buildOpenInDesktopLink(PROJECT, { path: at('界'.repeat(4096)) })).toBeNull();
    expect(buildOpenInDesktopLink(PROJECT, { path: at('bad\uD800.md') })).toBeNull();
    expect(
      buildOpenInDesktopLink(PROJECT, { path: at('notes.md'), anchor: 'bad\uDC00' }),
    ).toBeNull();
  });
  test.each([
    { path: at('projects/atlas/launch-tracker.md'), anchor: 'launch-gates' },
    { path: at('spaces/日本語 #?.md'), anchor: 'heading #?%/中文' },
    { path: at('literal%2Fname.mdx') },
    { path: at('__notes.md'), anchor: 'heading' },
    { path: at('__drafts/page.md') },
    { path: at('notes/__system__.md') },
    { path: at('__system__.md') },
    { path: at('__skill__-notes.md') },
    { path: at('__config__/ordinary-page.md') },
    { path: at('tool.py') },
    { path: at('README') },
  ])('round-trips separate destination $path', (destination) => {
    const link = buildOpenInDesktopLink(PROJECT, destination);
    expect(link).not.toBeNull();
    const url = new URL(link ?? '');
    expect(Object.fromEntries(url.searchParams)).toEqual({ brain: BRAIN, ...destination });
    expect(link).not.toContain('token=');
  });

  test('does not alter project identity parsing', () => {
    expect(parseCloudBrainUrl(`${PROJECT}/extra?query#anchor`)?.projectUrl).toBe(BRAIN);
    const link = buildOpenInDesktopLink(`${PROJECT}/extra?query#anchor`, { path: at('notes.md') });
    expect(new URL(link ?? '').searchParams.get('brain')).toBe(BRAIN);
  });

  test.each([PROJECT, BRAIN])(
    'a link built for %s names the brain at its /brains/ address in the open link',
    (brainUrl) => {
      const link = new URL(buildOpenInDesktopLink(brainUrl, { path: at('notes.md') }) ?? '');
      expect(link.protocol).toBe('openknowledge:');
      expect(link.hostname).toBe('open');
      expect([...link.searchParams.keys()]).toEqual(['brain', 'path']);
      expect(link.searchParams.get('brain')).toBe(BRAIN);
    },
  );

  test.each([
    '',
    '../secret',
    'a/../b',
    '/absolute',
    'a//b',
    'a/./b',
    'a\\b',
    '__system__',
    '__skill__/global/test',
    '__template__/test',
    '__extskill__/test',
    '.openknowledge/skills/test/SKILL',
    'notes/.git/config',
    'nul\u0000name',
  ])('rejects unsafe document %j', (path) =>
    expect(buildOpenInDesktopLink(PROJECT, { path: at(path) })).toBeNull(),
  );
});

describe('the web address of a page in a brain', () => {
  const SERVER = 'https://app.openknowledge.com';

  test.each([
    ['a brain', '/acme/team-wiki'],
    ['a brain with a trailing slash', '/acme/team-wiki/'],
    ['a page', '/acme/team-wiki/~/plans/roadmap'],
    ['a heading of a page', '/acme/team-wiki/~/notes/q3%20plan#launch-gates'],
    ['a comment thread on a page', '/acme/team-wiki/~/notes?thread=thread_1'],
    ['a settings page of a brain', '/acme/team-wiki/~/settings/general'],
    ['a page at its earlier address', '/acme/team-wiki#/notes/q3'],
  ])('%s is read with its workspace, its brain and its whole path', (_name, path) => {
    expect(parseCloudPageLink(`${SERVER}${path}`)).toEqual({
      server: SERVER,
      workspace: 'acme',
      brain: 'team-wiki',
      path,
    });
  });

  test('a brain address that spells a plain character as an escape is read as its plain spelling', () => {
    expect(parseCloudPageLink(`${SERVER}/%61cme/team%2Dwiki/~/plans/roadmap#goals`)).toEqual({
      server: SERVER,
      workspace: 'acme',
      brain: 'team-wiki',
      path: '/acme/team-wiki/~/plans/roadmap#goals',
    });
  });

  test.each([
    ['a workspace', `${SERVER}/inkeep`],
    ['a workspace settings page', `${SERVER}/inkeep/~/settings/billing`],
    ['an account page', `${SERVER}/~/account/profile`],
    ['sign-in', `${SERVER}/auth/authorize?client_id=ok-cli`],
    ['an invitation', `${SERVER}/invitations/inv_1`],
    ['a brain by its id', `${SERVER}/brains/11111111-2222-3333-4444-555555555555`],
    ['a brain API address', `${SERVER}/acme/team-wiki/api/documents?path=a.png`],
    ['a brain MCP address', `${SERVER}/acme/team-wiki/mcp`],
    ["this computer's own brain address", `${SERVER}/this-device/0195ca00/~/notes`],
    ['a name no brain can have', `${SERVER}/inkeep/Eng_KBs/~/notes`],
    ['an address with credentials', 'https://ada:secret@app.openknowledge.com/acme/team-wiki'],
    ['an app link', 'openknowledge-cloud://acme/team-wiki'],
    ['a path that climbs out of the brain', `${SERVER}/acme/team-wiki/~/../../../auth/authorize`],
    ['an address with a control character', `${SERVER}/acme/team-wiki/~/a\nb`],
    ['an address that is too long', `${SERVER}/acme/team-wiki/~/${'a'.repeat(16384)}`],
    ['a brain name with an escaped slash', `${SERVER}/acme/team%2Fwiki/~/plan`],
    ['no address', 'not an address'],
  ])('%s is not read as one', (_name, address) => {
    expect(parseCloudPageLink(address)).toBeNull();
  });
});
