import { describe, expect, it } from 'vitest';
import { BACKGROUND_COPY_TEMPLATES, backgroundCopy } from './copy.ts';

describe('backgroundCopy', () => {
  it('declares exactly the placeholders each template uses', () => {
    for (const [name, template] of Object.entries(BACKGROUND_COPY_TEMPLATES)) {
      const used = [...template.text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(used, name).toEqual(Object.keys(template.params).sort());
    }
  });

  it('fills every placeholder of a template', () => {
    expect(backgroundCopy('quitFailedTitle', { product: 'OpenKnowledge Cloud' })).toBe(
      'Couldn’t quit OpenKnowledge Cloud',
    );
    expect(backgroundCopy('rowLine', { label: 'Team KB', detail: 'In sync' })).toBe(
      'Team KB · In sync',
    );
  });
});
