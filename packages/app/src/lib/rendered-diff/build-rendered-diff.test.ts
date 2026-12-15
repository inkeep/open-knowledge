import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { describe, expect, test, vi } from 'vitest';
import { RENDERED_DIFF_SIZE_CEILING } from '../diff-presentation/protocol';
import { compareBlocks, RENDERED_CHANGE_CEILING } from './block-diff';
import { buildRenderedDiff, type RenderedDiff, type SpanChange } from './build-rendered-diff';
import { largeStructuredDiffFixture } from './large-structured-diff.test-helper';

const schema = getSchema(sharedExtensions);
const md = new MarkdownManager({ extensions: sharedExtensions });

function ok(before: string, after: string): RenderedDiff {
  const r = buildRenderedDiff(before, after, schema, md);
  if (!r.ok) throw new Error(`expected ok, got failure: ${r.reason}`);
  return r;
}

function counts(changes: readonly SpanChange[]): { ins: number; del: number } {
  let ins = 0;
  let del = 0;
  for (const c of changes) {
    if (c.toB > c.fromB) ins++;
    if (c.toA > c.fromA) del++;
  }
  return { ins, del };
}

describe('buildRenderedDiff', () => {
  test('no change → ok with zero changes', () => {
    const r = ok('# Title\n\nSame body.', '# Title\n\nSame body.');
    expect(r.changes.length).toBe(0);
  });

  test('pure insertion → an inserted range, no deletion', () => {
    const r = ok('Alpha.\n\nBeta.', 'Alpha.\n\nBeta.\n\nGamma.');
    const { ins, del } = counts(r.changes);
    expect(ins).toBeGreaterThan(0);
    expect(del).toBe(0);
  });

  test('pure deletion → a deleted range, no insertion', () => {
    const r = ok('Alpha.\n\nBeta.\n\nGamma.', 'Alpha.\n\nGamma.');
    const { ins, del } = counts(r.changes);
    expect(del).toBeGreaterThan(0);
    expect(ins).toBe(0);
  });

  test('word replacement → both an insertion and a deletion', () => {
    const r = ok('The north star guides us.', 'The polar star guides us.');
    const { ins, del } = counts(r.changes);
    expect(ins).toBeGreaterThan(0);
    expect(del).toBeGreaterThan(0);
  });

  test('reconstructed after-doc round-trips the after body', () => {
    const before = '# H\n\none';
    const after = '# H\n\none\n\ntwo';
    const r = ok(before, after);
    expect(md.serialize(r.afterDoc.toJSON()).trim()).toBe(after.trim());
  });

  test('over the size ceiling → ok:false (source fallback)', () => {
    const huge = 'x'.repeat(RENDERED_DIFF_SIZE_CEILING + 1);
    const r = buildRenderedDiff(huge, `${huge}!`, schema, md);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('ceiling');
  });

  test('block edits beyond the change ceiling exceed the display limit however slow the clock runs', () => {
    const before = 'Unchanged anchor.';
    const paragraphs = Array.from(
      { length: RENDERED_CHANGE_CEILING + 1 },
      (_, index) => `Inserted ${index}.`,
    );
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    try {
      expect(buildRenderedDiff(before, [before, ...paragraphs].join('\n\n'), schema, md)).toEqual({
        ok: false,
        reason: 'ceiling',
      });
    } finally {
      clock.mockRestore();
    }
  });

  test('the display ceiling counts span and mark changes together', () => {
    const paragraphs = Array.from({ length: 400 }, (_, index) => `Paragraph ${index}.`);
    const before = paragraphs.join('\n\n');
    const after = (marked: number) =>
      [
        ...paragraphs.map((paragraph, index) => (index < marked ? `**${paragraph}**` : paragraph)),
        'Inserted paragraph.',
      ].join('\n\n');
    const atLimit = ok(before, after(399));
    expect(counts(atLimit.changes)).toEqual({ ins: 1, del: 0 });
    expect(atLimit.markChanges).toHaveLength(399);
    expect(
      atLimit.markChanges.every((change) => change.kind === 'add' && change.markName === 'strong'),
    ).toBe(true);
    const aboveLimit = buildRenderedDiff(before, after(400), schema, md);
    expect(aboveLimit.ok).toBe(false);
    if (!aboveLimit.ok) expect(aboveLimit.reason).toBe('ceiling');
  });

  test('no change → no mark changes either', () => {
    const r = ok('**Bold** and plain.', '**Bold** and plain.');
    expect(r.markChanges.length).toBe(0);
  });

  test('bold removed (text unchanged) → a remove mark change, no content change', () => {
    const r = ok('one **two three** four', 'one two three four');
    expect(r.changes.length).toBe(0);
    expect(r.markChanges.length).toBe(1);
    const [mc] = r.markChanges;
    expect(mc.kind).toBe('remove');
    expect(mc.markName).toBe('strong');
    expect(mc.toB).toBeGreaterThan(mc.fromB);
    expect(mc.fromA).toBe(mc.fromB);
    expect(mc.toA).toBe(mc.toB);
  });

  test('bold added (text unchanged) → an add mark change', () => {
    const r = ok('one two three four', 'one **two three** four');
    expect(r.changes.length).toBe(0);
    expect(r.markChanges.length).toBe(1);
    expect(r.markChanges[0]?.kind).toBe('add');
    expect(r.markChanges[0]?.markName).toBe('strong');
  });

  test('link removed → a remove mark change on the link mark', () => {
    const r = ok('see [the docs](https://example.com) now', 'see the docs now');
    expect(r.markChanges.some((m) => m.kind === 'remove' && m.markName === 'link')).toBe(true);
  });

  test('mark on newly inserted text is not double-reported (dropped)', () => {
    const r = ok('start.', 'start. **fresh bold**');
    const { ins } = counts(r.changes);
    expect(ins).toBeGreaterThan(0);
    expect(r.markChanges.length).toBe(0);
  });

  test('editing one list item leaves the other items untouched', () => {
    const before = `- [[proposals/0001|Proposal 0001]] vision.
- [[specs/x/spec|Spec A]] tasks.
- Old third item.`;
    const after = `- [[proposals/0001|Proposal 0001]] vision.
- [[specs/x/spec|Spec A]] tasks.
- Reworded third item.`;
    const r = ok(before, after);
    expect(r.changes.length).toBe(2);
    const touched = r.changes
      .map(
        (c) =>
          (c.toB > c.fromB ? r.afterDoc.textBetween(c.fromB, c.toB, ' ') : '') +
          (c.toA > c.fromA ? r.beforeDoc.textBetween(c.fromA, c.toA, ' ') : ''),
      )
      .join('');
    expect(touched).toContain('third item');
    expect(touched).not.toContain('Proposal');
    expect(touched).not.toContain('Spec');
  });

  test('inserting an ordered item keeps renumbered existing items aligned', () => {
    const result = ok('1. Alpha\n2. Beta\n3. Gamma', '1. Alpha\n2. Inserted\n3. Beta\n4. Gamma');
    expect(counts(result.changes)).toEqual({ ins: 1, del: 0 });
    const [change] = result.changes;
    expect(result.afterDoc.textBetween(change.fromB, change.toB, ' ')).toBe('Inserted');
    expect(result.markChanges).toEqual([]);
  });

  test.each([
    ['1. Alpha\n2. Beta', '1. Alpha\n9. Beta'],
    ['- Alpha', '-  Alpha'],
    ['- [x] Done', '- [X] Done'],
    ['- Alpha\n  - Nested', '- Alpha\n    - Nested'],
    ['- Alpha\n- Beta', '* Alpha\n* Beta'],
    ['1. Alpha\n2. Beta', '1) Alpha\n2) Beta'],
    ['- Alpha\n  - Nested', '- Alpha\n  + Nested'],
  ])('ignores source-only list spelling changes: %s', (before, after) => {
    const result = ok(before, after);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
    expect(result.beforeDoc.textContent).toBe(result.afterDoc.textContent);
  });

  test.each([
    ['```js\nsame\n```', '```js\nsame\n````'],
    ['# Same', '  # Same'],
    ['# Same', '#  Same'],
    ['| Head | Other |\n| --- | --- |\n| Same | Text |', 'Head | Other\n--- | ---\nSame | Text'],
    ['| Head |\n| --- |\n| Same |', '| Head |\n| ---- |\n|  Same  |'],
  ])('ignores non-rendered block fidelity changes: %s', (before, after) => {
    const result = ok(before, after);
    expect(result.beforeDoc.toJSON()).not.toEqual(result.afterDoc.toJSON());
    expect(result.beforeDoc.textContent).toBe(result.afterDoc.textContent);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
  });

  test('rewrite + reorder of bullets stays block-level (no word-salad)', () => {
    const before = `- Agent Activity Panel (per-file diffs, per-file undo).
- Change summaries per write.`;
    const after = `- **Timeline tab** — a unified human+agent feed.
- Agent Activity Panel (separate, agent-scoped: per-file diffs, per-file undo).
- Change summaries per write, shown on Timeline rows.`;
    const r = ok(before, after);
    expect(r.changes.length).toBeLessThanOrEqual(6);
  });
});

describe('direct structural comparison', () => {
  test.each([
    ['# Same', '## Same'],
    ['1. Same', '3. Same'],
    ['- Same', '1. Same'],
    ['- [ ] Same', '- [x] Same'],
    ['![same](a.png)', '![same](b.png)'],
    ['```js\nsame\n```', '```ts\nsame\n```'],
    ['<Card title="a" />', '<Card title="b" />'],
  ])('detects attribute changes with equal visible text: %s', (before, after) => {
    const result = ok(before, after);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
    expect(result.afterDoc.toJSON()).toEqual(
      schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
    );
  });
  test.each(['list', 'listItem'])('preserves %s spread changes', (type) => {
    const beforeDoc = schema.nodeFromJSON(md.parseWithFallback('- Same'));
    const afterJSON = beforeDoc.toJSON();
    const list = afterJSON.content?.[0];
    const node = type === 'list' ? list : list?.content?.[0];
    if (!node) throw new Error('list fixture missing');
    node.attrs = { ...node.attrs, spread: true };
    const result = compareBlocks(beforeDoc, schema.nodeFromJSON(afterJSON));
    if (!result.ok) throw new Error(result.reason);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
  });

  test.each(['list', 'listItem'])('ignores future %s source fidelity attributes', (type) => {
    const spec = schema.nodes[type].spec;
    const extendedSchema = new Schema({
      nodes: schema.spec.nodes.update(type, {
        ...spec,
        attrs: { ...spec.attrs, sourceFutureFidelity: { default: null } },
      }),
      marks: schema.spec.marks,
    });
    const beforeDoc = extendedSchema.nodeFromJSON(md.parseWithFallback('- Same'));
    const afterJSON = beforeDoc.toJSON();
    const list = afterJSON.content?.[0];
    const node = type === 'list' ? list : list?.content?.[0];
    if (!node) throw new Error('list fixture missing');
    node.attrs = { ...node.attrs, sourceFutureFidelity: 'retained spelling' };
    const afterDoc = extendedSchema.nodeFromJSON(afterJSON);
    const result = compareBlocks(beforeDoc, afterDoc);
    if (!result.ok) throw new Error(result.reason);
    expect(result.changes).toEqual([]);
    expect(afterDoc.toJSON()).toEqual(afterJSON);
  });

  test.each(['sourceRaw', 'sourceDirty'])('preserves JSX %s used by rendered fallbacks', (attr) => {
    const beforeDoc = schema.nodeFromJSON(md.parseWithFallback('<Unknown title="same" />'));
    const afterJSON = beforeDoc.toJSON();
    const component = afterJSON.content?.[0];
    if (!component) throw new Error('JSX fixture missing');
    component.attrs = {
      ...component.attrs,
      [attr]: attr === 'sourceRaw' ? '<Unknown  title="same" />' : true,
    };
    const result = compareBlocks(beforeDoc, schema.nodeFromJSON(afterJSON));
    if (!result.ok) throw new Error(result.reason);
    expect(counts(result.changes)).toEqual({ ins: 1, del: 1 });
  });

  test.each([
    ['a **b** c', 'a __b__ c'],
    ['a *b* c', 'a _b_ c'],
    ['a ~~b~~ c', 'a ~b~ c'],
    ['a `b` c', 'a ``b`` c'],
    ['a ` b ` c', 'a `b` c'],
    ['a [l](https://x.invalid "t") c', "a [l](https://x.invalid 't') c"],
    ['a [l](https://x.invalid) c', 'a [l](<https://x.invalid>) c'],
    ['a **<Badge>x</Badge>** c', 'a __<Badge>x</Badge>__ c'],
  ])('re-spelling a mark from %j to %j is not a change', (before, after) => {
    expect(schema.nodeFromJSON(md.parseWithFallback(before)).toJSON()).not.toEqual(
      schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
    );
    const result = ok(before, after);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([]);
  });

  test('a changed link title is still a mark change', () => {
    expect(
      ok('a [l](https://x.invalid "t") c', 'a [l](https://x.invalid "u") c').markChanges,
    ).toEqual([
      { fromA: 3, toA: 4, fromB: 3, toB: 4, markName: 'link', kind: 'remove' },
      { fromA: 3, toA: 4, fromB: 3, toB: 4, markName: 'link', kind: 'add' },
    ]);
  });

  test('link destination changes compare full mark attributes at literal positions', () => {
    const result = ok('a [link](https://a.invalid) z', 'a [link](https://b.invalid) z');
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([
      { fromA: 3, toA: 7, fromB: 3, toB: 7, markName: 'link', kind: 'remove' },
      { fromA: 3, toA: 7, fromB: 3, toB: 7, markName: 'link', kind: 'add' },
    ]);
  });
  test('inline atom marks are detected', () => {
    const image = schema.nodes.image.create({ src: 'a.png', alt: 'x' });
    const before = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, image));
    const after = schema.nodes.doc.create(
      null,
      schema.nodes.paragraph.create(null, image.mark([schema.marks.strong.create()])),
    );
    const result = compareBlocks(before, after);
    if (!result.ok) throw new Error(result.reason);
    expect(result.changes).toEqual([]);
    expect(result.markChanges).toEqual([
      { fromA: 1, toA: 2, fromB: 1, toB: 2, markName: 'strong', kind: 'add' },
    ]);
  });
  test('shifted blocks retain separate before and after mark coordinates', () => {
    const result = ok('**word**', 'new\n\nword');
    expect(result.markChanges).toEqual([
      { fromA: 1, toA: 5, fromB: 6, toB: 10, markName: 'strong', kind: 'remove' },
    ]);
  });
  test('each inserted block has an individual decoration range', () => {
    const result = ok('a', 'a\n\nb\n\nc');
    expect(result.changes).toEqual([
      { fromA: 0, toA: 0, fromB: 3, toB: 6 },
      { fromA: 0, toA: 0, fromB: 6, toB: 9 },
    ]);
  });
});

test('large tables, marks, and JSX compare directly within a bounded unit budget', () => {
  const { before, after } = largeStructuredDiffFixture();
  const started = performance.now();
  const result = ok(before, after);
  let mentions = 0;
  result.afterDoc.descendants((node) => {
    if (node.type.name === 'userMention') mentions++;
  });
  expect(mentions).toBe(113);
  expect(result.changes).toHaveLength(26);
  expect(result.markChanges).toEqual([]);
  expect(result.afterDoc.toJSON()).toEqual(
    schema.nodeFromJSON(md.parseWithFallback(after)).toJSON(),
  );
  expect(performance.now() - started).toBeLessThan(5000);
}, 10000);
