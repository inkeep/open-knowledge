import { describe, expect, it } from 'vitest';
import { reimportCandidates } from './skill-reimport.ts';

const noFrontmatter = () => undefined;

describe('reimportCandidates', () => {
  const dirs = [
    { name: 'alpha', dir: '/tmp/src/alpha' },
    { name: 'beta', dir: '/tmp/src/beta' },
    { name: 'note-taking', dir: '/tmp/src/note-taking' },
  ];

  it('prefers the recorded upstream dir over the local name', () => {
    const pick = reimportCandidates(dirs, {
      recordedSkill: 'beta',
      localName: 'alpha',
      frontmatterNameOf: noFrontmatter,
    });
    expect(pick[0]?.name).toBe('beta');
  });

  it('falls back to the local name when nothing was recorded', () => {
    const pick = reimportCandidates(dirs, { localName: 'alpha', frontmatterNameOf: noFrontmatter });
    expect(pick[0]?.name).toBe('alpha');
  });

  it('matches a bundle whose frontmatter name differs from its directory', () => {
    const pick = reimportCandidates(dirs, {
      localName: 'vercel-react-native-skills',
      frontmatterNameOf: (dir) =>
        dir === '/tmp/src/beta' ? 'vercel-react-native-skills' : undefined,
    });
    expect(pick[0]?.name).toBe('beta');
  });

  it('resolves a pre-rename install against the renamed bundle', () => {
    const pick = reimportCandidates(dirs, {
      recordedSkill: 'open-knowledge-pack-plain-notes',
      localName: 'open-knowledge-pack-plain-notes',
      frontmatterNameOf: noFrontmatter,
    });
    expect(pick[0]?.name).toBe('note-taking');
  });

  it('takes the sole skill of a single-skill source', () => {
    const pick = reimportCandidates([{ name: 'whatever', dir: '/tmp/src/whatever' }], {
      localName: 'renamed-locally',
      frontmatterNameOf: noFrontmatter,
    });
    expect(pick[0]?.name).toBe('whatever');
  });

  it('declines rather than guessing in a multi-skill source', () => {
    expect(
      reimportCandidates(dirs, { localName: 'absent', frontmatterNameOf: noFrontmatter }),
    ).toEqual([]);
  });
});
