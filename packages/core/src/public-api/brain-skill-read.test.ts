import { describe, expect, it } from 'vitest';
import { readBrainSkill, SkillContentMissingError } from './brain-skill-read.ts';
import { createPublicApiClient } from './client.ts';

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';

const record = {
  name: 'trip-log',
  description: 'Use when logging a trip.',
  path: '.agents/skills/trip-log/SKILL.md',
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: ['references/route.md'],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
};

const files = [
  { path: 'SKILL.md', text: '---\nname: trip-log\n---\n# Trip log\n' },
  { path: 'references/route.md', text: '# Route\n' },
];

function skillsAnswering(answer: () => Response, seen: string[] = []) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async (url) => {
      seen.push(new URL(String(url)).search);
      return answer();
    },
  }).brains.skills;
}

describe('readBrainSkill', () => {
  it('reads the skill and the text of its files, SKILL.md included, with one request', async () => {
    const seen: string[] = [];
    const skills = skillsAnswering(() => Response.json({ ...record, files }), seen);
    expect(
      await readBrainSkill(skills, { brainId: BRAIN_ID, name: 'trip-log', includeContent: true }),
    ).toEqual({ ...record, files });
    expect(seen).toEqual(['?includeContent=true']);
  });

  it('reads the skill without its files when content is not asked for', async () => {
    const skills = skillsAnswering(() => Response.json(record));
    expect(await readBrainSkill(skills, { brainId: BRAIN_ID, name: 'trip-log' })).toEqual(record);
  });

  it('refuses a content read that a server answered without the files', async () => {
    const skills = skillsAnswering(() => Response.json(record));
    await expect(
      readBrainSkill(skills, { brainId: BRAIN_ID, name: 'trip-log', includeContent: true }),
    ).rejects.toBeInstanceOf(SkillContentMissingError);
  });

  it('keeps a missing skill a 404', async () => {
    const skills = skillsAnswering(() =>
      Response.json(
        { defined: true, code: 'NOT_FOUND', message: 'Skill not found.' },
        { status: 404 },
      ),
    );
    await expect(
      readBrainSkill(skills, { brainId: BRAIN_ID, name: 'trip-log', includeContent: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
