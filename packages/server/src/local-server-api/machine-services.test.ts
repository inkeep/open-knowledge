import type { Warning } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { SKILL_WRITE_NOT_YET_VISIBLE_WARNING, settleSkillWrites } from './machine-services.ts';
import type { MovedSkill, SkillScopeMove } from './skills.ts';

const notYetVisible: Warning = {
  code: 'skill_write_not_yet_visible',
  detail: SKILL_WRITE_NOT_YET_VISIBLE_WARNING,
};

function recordingWrites(settles: boolean) {
  const events: string[] = [];
  const writes = settleSkillWrites(
    {
      moveScope: async (
        _input: SkillScopeMove,
        requestId: string | undefined,
      ): Promise<MovedSkill> => {
        events.push(`moveScope ${requestId}`);
        return { droppedLocations: [] };
      },
    },
    async () => {
      await new Promise((resolve) => setImmediate(resolve));
      events.push('settled');
      return settles;
    },
  );
  return { events, writes };
}

const moveInput: SkillScopeMove = {
  name: 'trip-log',
  fromScope: 'project',
  toScope: 'global',
};

describe('settleSkillWrites', () => {
  test('a write whose settle did not finish says the change is not yet visible', async () => {
    const { writes } = recordingWrites(false);
    const moved = await writes.moveScope?.(moveInput, 'request-1');
    expect(moved?.warnings).toEqual([notYetVisible]);
  });

  test('a move answers only after the store settles, unchanged when it settled, and receives its arguments', async () => {
    const { events, writes } = recordingWrites(true);
    expect((await writes.moveScope?.(moveInput, 'request-1'))?.warnings).toBeUndefined();
    expect(events).toEqual(['moveScope request-1', 'settled']);
  });
});
