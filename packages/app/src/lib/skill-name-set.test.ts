// @vitest-environment node

import { setImmediate } from 'node:timers/promises';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { hashFromSkillPreview } from '@/lib/doc-hash';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { serveDeviceSkills } from './device-skills.test-helper';
import { getSkillNameSnapshot, skillRefNavHashForHit } from './skill-name-set';

const brain = vi.hoisted(() => ({ callBrainSkills: vi.fn() }));

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: brain.callBrainSkills,
}));

const managedHit = {
  scope: 'global' as const,
  path: 'SKILL.md',
  managed: true,
  absolutePath: '/opt/skills/release-notes/SKILL.md',
};
const brainHit = { scope: 'project' as const, path: '.claude/skills/triage/SKILL.md' };
const globalHit = { scope: 'global' as const, path: 'SKILL.md' };

describe('skillRefNavHashForHit', () => {
  test('a managed skill opens its preview from either view', () => {
    const preview = hashFromSkillPreview({
      flavor: 'builtin',
      source: '/opt/skills/release-notes',
      name: 'release-notes',
      subtitle: '',
      level: 'global',
    });
    expect(skillRefNavHashForHit('release-notes', managedHit, 'studio')).toBe(preview);
    expect(skillRefNavHashForHit('release-notes', managedHit, 'plain')).toBe(preview);
  });

  test('a brain skill opens at the address of the view the link was followed from', () => {
    publishListedDocuments(['.claude/skills/triage/SKILL.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    expect(skillRefNavHashForHit('triage', brainHit, 'studio')).toBe(
      '#/__skills__/.claude/skills/triage/SKILL.md',
    );
    expect(skillRefNavHashForHit('triage', brainHit, 'plain')).toBe(
      '#/.claude/skills/triage/SKILL.md',
    );
  });

  test('a brain skill the listing does not name yet opens at its own plain-view address', () => {
    expect(skillRefNavHashForHit('triage', brainHit, 'plain')).toBe(
      '#/.claude/skills/triage/SKILL.md',
    );
  });

  test('a Global skill keeps its one address from the Studio view', () => {
    expect(skillRefNavHashForHit('triage', globalHit, 'studio')).toBe(
      skillRefNavHashForHit('triage', globalHit, 'plain'),
    );
    expect(skillRefNavHashForHit('triage', globalHit, 'studio')).not.toContain('__skills__');
  });
});

function skillListResponse(...names: string[]): Response {
  return Response.json({
    skills: names.map((name) => ({
      name,
      scope: 'project',
      path: `.claude/skills/${name}/SKILL.md`,
      installed: true,
      hosts: ['claude'],
    })),
    truncated: false,
  });
}

const NO_GLOBAL_SKILLS = { items: [], nextCursor: null, etag: null, hostAliases: {} };

test('a late skill read leaves the current brain loading until its own response arrives', async () => {
  const initialScope = getBrainScope();
  const previousBrain = { brainPath: '/projects/previous-brain' };
  const previousGlobalReadStarted = Promise.withResolvers<void>();
  const previousGlobalRead = Promise.withResolvers<typeof NO_GLOBAL_SKILLS>();
  const currentBrainReadStarted = Promise.withResolvers<void>();
  const currentBrainRead = Promise.withResolvers<Response>();
  const readCurrentBrain = vi
    .fn(async () => skillListResponse('current-brain-skill'))
    .mockImplementationOnce(() => {
      currentBrainReadStarted.resolve();
      return currentBrainRead.promise;
    });

  vi.stubGlobal('window', new EventTarget());
  brain.callBrainSkills.mockImplementation(async () =>
    getBrainScope().brainPath === previousBrain.brainPath
      ? skillListResponse('previous-brain-skill')
      : readCurrentBrain(),
  );
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.list', async () => {
    if (getBrainScope().brainPath !== previousBrain.brainPath) return NO_GLOBAL_SKILLS;
    previousGlobalReadStarted.resolve();
    return previousGlobalRead.promise;
  });
  onTestFinished(async () => {
    previousGlobalRead.resolve(NO_GLOBAL_SKILLS);
    currentBrainRead.resolve(skillListResponse('current-brain-skill'));
    await setImmediate();
    switchBrainScope(initialScope);
    vi.unstubAllGlobals();
    brain.callBrainSkills.mockReset();
  });

  switchBrainScope(previousBrain);
  getSkillNameSnapshot();
  await previousGlobalReadStarted.promise;

  switchBrainScope({ brainPath: '/projects/current-brain' });
  getSkillNameSnapshot();
  await currentBrainReadStarted.promise;

  previousGlobalRead.resolve(NO_GLOBAL_SKILLS);
  await setImmediate();
  expect(getSkillNameSnapshot(), 'the previous brain published a snapshot').toBeNull();

  await setImmediate();
  expect(getSkillNameSnapshot(), 'a second reader bypassed the pending response').toBeNull();

  currentBrainRead.resolve(skillListResponse('current-brain-skill'));
  await setImmediate();
  expect(Array.from(getSkillNameSnapshot()?.keys() ?? [])).toEqual(['current-brain-skill']);
});
