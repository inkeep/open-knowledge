import { describe, expect, it } from 'vitest';
import { WARNING_CODE_MEANINGS } from './warning-codes.ts';
import { replyWarnings, type Warning, WarningSchema, WarningsSchema } from './warnings.ts';

const nearFull: Warning = {
  code: 'capacity_near_full',
  detail: 'This brain uses 9 GB of its 10 GB limit; writes stop at 10 GB.',
};
const copyKept: Warning = {
  code: 'skill_copy_kept',
  detail: 'The copy in the claude folder was made by hand and was left as it is.',
};

describe('replyWarnings', () => {
  it('leaves the warnings key out when there is nothing to report', () => {
    const reply = { path: 'skills/a/SKILL.md', ...replyWarnings([]) };
    expect(reply).toEqual({ path: 'skills/a/SKILL.md' });
    expect(Object.hasOwn(reply, 'warnings')).toBe(false);
  });

  it('returns every entry, in order, when there is something to report', () => {
    expect(replyWarnings([copyKept, nearFull])).toEqual({ warnings: [copyKept, nearFull] });
  });

  it('produces a list the shared schema accepts, and an empty list it refuses', () => {
    expect(WarningsSchema.safeParse(replyWarnings([nearFull]).warnings).success).toBe(true);
    expect(WarningsSchema.safeParse([]).success).toBe(false);
  });
});

describe('WarningSchema', () => {
  it('links to the warning catalog without repeating its entries in the code field', () => {
    const description = WarningSchema.shape.code.meta()?.description;
    expect(description).toContain('https://openknowledge.com/docs/warnings');
    for (const meaning of Object.values(WARNING_CODE_MEANINGS))
      expect(description).not.toContain(meaning);
  });

  it('accepts a code it does not know, so a reader on an older list still parses', () => {
    expect(WarningSchema.safeParse({ code: 'site_new_thing', detail: 'Something.' }).success).toBe(
      true,
    );
  });

  it('refuses an entry with fields beyond code and detail', () => {
    expect(WarningSchema.safeParse({ ...nearFull, usedBytes: 9 }).success).toBe(false);
  });
});
