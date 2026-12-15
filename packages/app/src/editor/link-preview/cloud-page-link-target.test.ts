import { expect, test } from 'vitest';
import { cloudPageLinkTarget } from './cloud-page-link-target';

const server = 'https://private.example.test:8443';

test.each([
  ['/studio/plans/~/Release%20notes.md#checks', 'Release notes.md', 'checks'],
  ['/studio/plans/#/Release%20notes.md#checks', 'Release notes.md', 'checks'],
  ['/studio/plans/~/notes/draft.mdx', 'notes/draft.mdx', null],
  ['/studio/plans/~/notes/draft', 'notes/draft', null],
  ['/studio/plans/~/-/settings.md', 'settings.md', null],
])('recognizes the file addressed by %s at its exact path', (path, expected, anchor) => {
  expect(cloudPageLinkTarget(server + path, server)).toEqual({
    workspace: 'studio',
    brain: 'plans',
    lookup: { path: expected },
    anchor,
  });
});

test('recognizes a Studio page by the document name its link carries', () => {
  expect(
    cloudPageLinkTarget(
      `${server}/studio/plans/~/skills/.claude/skills/triage/SKILL#checks`,
      server,
    ),
  ).toEqual({
    workspace: 'studio',
    brain: 'plans',
    lookup: { name: '.claude/skills/triage/SKILL' },
    anchor: 'checks',
  });
});

test.each([
  `${server}/studio/plans/`,
  `${server}/studio/plans/~/notes/`,
  `${server}/studio/plans/~/settings/general`,
  `${server}/studio/plans/~/skills`,
  `${server}/studio/plans/~/skills/preview/triage`,
  `${server}/studio/plans/~/skills/file/triage/setup`,
  `${server}/studio/plans/~/__template__/Weekly%20review`,
  `${server}/file-invitations/accept#/notes`,
  `${server}/studio/plans/~/__system__`,
  `${server}/studio/plans/~/notes/Roadmap.md?thread=t-1`,
  `${server}/studio/plans/#/notes/Roadmap?thread=t-1`,
  'https://private.example.test/studio/plans/~/notes',
  'https://another.example.test:8443/studio/plans/~/notes',
  './notes.md',
])('leaves %s as an ordinary link', (href) => {
  expect(cloudPageLinkTarget(href, server)).toBeNull();
});
