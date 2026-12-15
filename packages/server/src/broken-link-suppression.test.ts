import type { BrokenLinkSuppression } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  createReservedLogBrokenLinkSuppression,
  formatBrokenLinkSuppressionBrief,
  formatBrokenLinkSuppressionLine,
} from './broken-link-suppression.ts';

describe('createReservedLogBrokenLinkSuppression', () => {
  test('constructs only positive-count observations with the canonical reason', () => {
    expect(createReservedLogBrokenLinkSuppression(2)).toEqual({
      reason: 'reserved-log-policy',
      count: 2,
    });
    expect(createReservedLogBrokenLinkSuppression(0)).toBeUndefined();
    expect(createReservedLogBrokenLinkSuppression(-1)).toBeUndefined();
  });
});

describe('write and edit suppression lines', () => {
  const suppression = (count: number): BrokenLinkSuppression => ({
    reason: 'reserved-log-policy',
    count,
  });

  test('the full line reinterprets the empty list and points the user at the dead-link list', () => {
    const line = formatBrokenLinkSuppressionLine(suppression(2));
    expect(line).toContain('2 broken-link findings withheld');
    expect(line).toContain('does NOT mean every link resolves');
    expect(line).toContain('the dead-link list from `links` includes them');
  });

  test('an unrecognized reason still says the empty list is not an all-clear', () => {
    const line = formatBrokenLinkSuppressionLine({ reason: 'some-future-policy', count: 2 });
    expect(line).toContain('2 broken-link findings withheld');
    expect(line).toContain('does NOT mean every link resolves');
    expect(line).toContain('some-future-policy');
    expect(line).toContain('not yours to repair');
  });

  test('one withheld finding reads singular', () => {
    expect(formatBrokenLinkSuppressionLine(suppression(1))).toContain('1 broken-link finding ');
    expect(formatBrokenLinkSuppressionBrief(suppression(1))).toContain('1 broken-link finding ');
  });

  test('the brief points at the structured field and states the filtered-result invariant', () => {
    const brief = formatBrokenLinkSuppressionBrief(suppression(4));
    expect(brief).toContain('4 broken-link findings withheld');
    expect(brief).toContain('brokenLinkSuppression');
    expect(brief).toContain('does NOT mean every link resolves');
    expect(brief).toContain('nothing to repair');
  });

  test('both open with their own status glyph, because no consumer supplies one', () => {
    expect(formatBrokenLinkSuppressionLine(suppression(1))).toMatch(/^ℹ /);
    expect(formatBrokenLinkSuppressionBrief(suppression(1))).toMatch(/^ℹ /);
  });
});
