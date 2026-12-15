import { describe, expect, test } from 'vitest';
import { parseCloudBrainUrl } from './cloud-brain-url.ts';
import {
  buildCloudDesktopLink,
  parseCloudDesktopLink,
  parseCloudPageLink,
} from './cloud-desktop-link.ts';
import { storedDocumentPath } from './document-path.ts';

const PROJECT = 'https://app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555';
const BRAIN = 'https://app.openknowledge.com/brains/11111111-2222-3333-4444-555555555555';
const at = storedDocumentPath;

describe('Cloud Desktop destination transport', () => {
  test('does not emit an oversized or lossy UTF-16 destination', () => {
    expect(buildCloudDesktopLink(PROJECT, { path: at('界'.repeat(4096)) })).toBeNull();
    expect(buildCloudDesktopLink(PROJECT, { path: at('bad\uD800.md') })).toBeNull();
    expect(
      buildCloudDesktopLink(PROJECT, { path: at('notes.md'), anchor: 'bad\uDC00' }),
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
    const link = buildCloudDesktopLink(PROJECT, destination);
    expect(link).not.toBeNull();
    expect(parseCloudDesktopLink(link ?? '')).toEqual({ projectUrl: BRAIN, destination });
    expect(link).not.toContain('token=');
  });

  test('does not alter project identity parsing', () => {
    expect(parseCloudBrainUrl(`${PROJECT}/extra?query#anchor`)?.projectUrl).toBe(BRAIN);
    const link = buildCloudDesktopLink(`${PROJECT}/extra?query#anchor`, { path: at('notes.md') });
    expect(parseCloudDesktopLink(link ?? '')?.projectUrl).toBe(BRAIN);
  });

  test.each([PROJECT, BRAIN])(
    'a link built for %s names the brain at its /brains/ address under the brain host and field',
    (brainUrl) => {
      const link = new URL(buildCloudDesktopLink(brainUrl, { path: at('notes.md') }) ?? '');
      expect(link.hostname).toBe('brain');
      expect([...link.searchParams.keys()]).toEqual(['brain', 'path']);
      expect(link.searchParams.get('brain')).toBe(BRAIN);
    },
  );

  test.each([PROJECT, BRAIN])('a link naming %s opens the same brain', (brainUrl) => {
    const link = `openknowledge-cloud://brain?brain=${encodeURIComponent(brainUrl)}&path=notes.md`;
    expect(parseCloudDesktopLink(link)).toEqual({
      projectUrl: BRAIN,
      destination: { path: at('notes.md') },
    });
  });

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
    expect(buildCloudDesktopLink(PROJECT, { path: at(path) })).toBeNull(),
  );

  test('opens a link written with the brain host and field', () => {
    expect(
      parseCloudDesktopLink(
        `openknowledge-cloud://brain?brain=${encodeURIComponent(PROJECT)}&path=notes.md&anchor=top`,
      ),
    ).toEqual({ projectUrl: BRAIN, destination: { path: 'notes.md', anchor: 'top' } });
  });

  test.each([
    'openknowledge-cloud://project?project=',
    'openknowledge-cloud://brain?project=',
    'openknowledge-cloud://project?brain=',
  ])('rejects a link that uses the earlier project host or field: %s', (prefix) => {
    expect(
      parseCloudDesktopLink(`${prefix}${encodeURIComponent(PROJECT)}&path=notes.md&anchor=top`),
    ).toBeNull();
  });

  test('rejects a link that names the brain under both the new and the earlier field', () => {
    const value = encodeURIComponent(PROJECT);
    expect(
      parseCloudDesktopLink(
        `openknowledge-cloud://brain?brain=${value}&project=${value}&path=notes.md`,
      ),
    ).toBeNull();
  });

  test.each([
    'openknowledge://brain',
    'openknowledge-beta://brain',
    'https://brain',
    'openknowledge-cloud://evil',
    'openknowledge-cloud://user:password@brain',
    'openknowledge-cloud://brain:123',
    'openknowledge-cloud://brain/extra',
  ])('rejects wrong channel or authority %s', (base) => {
    expect(
      parseCloudDesktopLink(`${base}?brain=${encodeURIComponent(PROJECT)}&path=notes.md`),
    ).toBeNull();
  });

  test.each([
    '&path=second.md',
    '&brain=second',
    '&anchor=one&anchor=two',
    '&anchor=',
    '&token=secret',
    '#extra',
    '&path=%00',
  ])('rejects ambiguous or unknown transport fields %s', (suffix) => {
    const link = buildCloudDesktopLink(PROJECT, { path: at('notes.md') });
    expect(parseCloudDesktopLink(`${link}${suffix}`)).toBeNull();
  });

  test.each([
    'https://user:password@app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555',
    'http://external.example/projects/11111111-2222-3333-4444-555555555555',
    'file:///projects/11111111-2222-3333-4444-555555555555',
    `${PROJECT}?token=secret`,
    `${PROJECT}#heading`,
    `${PROJECT}/doc`,
  ])('rejects credentials or noncanonical inbound identity %s', (brain) => {
    expect(
      parseCloudDesktopLink(
        `openknowledge-cloud://brain?brain=${encodeURIComponent(brain)}&path=notes.md`,
      ),
    ).toBeNull();
  });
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
    ['a brain API address', `${SERVER}/acme/team-wiki/api/asset?path=a.png`],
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
