import { expect, test } from 'vitest';
import { toolResult } from '../../shared/tool-result.ts';
import { withinLinksBudget } from './links-budget.ts';

const documentId = (index: number) => `doc_${String(index).padStart(26, '0')}`;
const orphan = (index: number) => ({
  id: documentId(index),
  path: `notes/${index}.md`,
  title: 'x'.repeat(1000),
});
const parked = (index: number, path: string) => ({ id: documentId(10_000 + index), path });

test('a link list over the response budget is cut and says how many entries it left out', () => {
  const items = Array.from({ length: 400 }, (_, index) => orphan(index));
  const answer = withinLinksBudget(toolResult({ items })).structuredContent as {
    items: unknown[];
    omittedEntryCount?: number;
  };
  expect(answer.items.length).toBeLessThan(400);
  expect(answer.items.length + (answer.omittedEntryCount ?? 0)).toBe(400);
  expect(answer.items[0]).toEqual(orphan(0));
});

test('a link list inside the budget and a refusal are returned unchanged', () => {
  const small = toolResult({ items: [orphan(1)] });
  const refused = toolResult({ error: { code: 'BAD_REQUEST', message: 'No.', retryable: false } });
  expect(withinLinksBudget(small)).toBe(small);
  expect(withinLinksBudget(refused)).toBe(refused);
});

test('a cut backlink list leaves room for the unindexed documents it carries', () => {
  const unindexedDocuments = Array.from({ length: 20 }, (_, index) =>
    parked(index, `parked/${index}-${'y'.repeat(200)}.md`),
  );
  const items = Array.from({ length: 400 }, (_, index) => orphan(index));
  const result = withinLinksBudget(
    toolResult({ items, unindexedDocuments, unindexedDocumentCount: 25 }),
  );
  const answer = result.structuredContent as {
    items: unknown[];
    unindexedDocuments: unknown[];
    unindexedDocumentCount: number;
    omittedEntryCount: number;
  };
  expect(answer.unindexedDocuments).toEqual(unindexedDocuments);
  expect(answer.unindexedDocumentCount).toBe(25);
  expect(answer.items.length + answer.omittedEntryCount).toBe(400);
  expect(Buffer.byteLength(JSON.stringify(answer), 'utf8')).toBeLessThanOrEqual(256 * 1024);
});

test('forward links whose assets alone exceed the budget keep every link and say how many assets they left out', () => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    kind: 'document',
    target: `notes/${index}`,
    id: documentId(index),
    path: `notes/${index}.md`,
    title: 'Note',
    anchor: null,
  }));
  const assets = Array.from({ length: 600 }, (_, index) => {
    const path = `assets/${index}-${'z'.repeat(500)}.png`;
    return {
      kind: 'resolved',
      target: path,
      id: `ast_${index}`,
      path,
      references: [{ role: 'image', line: index, column: 0 }],
    };
  });
  const answer = withinLinksBudget(toolResult({ items, assets })).structuredContent as {
    items: unknown[];
    assets: unknown[];
    omittedEntryCount?: number;
    omittedAssetCount: number;
  };
  expect(answer.items).toEqual(items);
  expect(answer.omittedEntryCount).toBeUndefined();
  expect(answer.assets.length).toBeGreaterThan(0);
  expect(answer.assets.length + answer.omittedAssetCount).toBe(600);
  expect(answer.assets[0]).toEqual(assets[0]);
  expect(Buffer.byteLength(JSON.stringify(answer), 'utf8')).toBeLessThanOrEqual(256 * 1024);
});

const BUDGET = 256 * 1024;
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const forwardLink = (index: number, padding: number) => {
  const target = `notes/${String(index).padStart(4, '0')}`;
  return {
    kind: 'document' as const,
    target,
    id: documentId(index),
    path: `${target}.md`,
    title: 'x'.repeat(padding),
    anchor: null,
  };
};
const missingAsset = (target: string) => ({
  kind: 'missing',
  target,
  reason: 'no_such_asset',
  references: [{ role: 'image', line: 1, column: 1 }],
});
const sizedAsset = (size: number, fill: string) => {
  const base = missingAsset('');
  return missingAsset(fill.repeat(size - bytesOf(base)));
};

test('every forward link is kept when cutting only assets fits', () => {
  const frame = bytesOf({
    items: [],
    assets: [],
    omittedAssetCount: 2,
  });
  const rowBytes = bytesOf(forwardLink(0, 0));
  const room = BUDGET - frame;
  const count = 200;
  const padding = Math.floor((room - (count - 1)) / count) - rowBytes;
  const items = Array.from({ length: count }, (_, index) => forwardLink(index, padding));
  const spare = room - (bytesOf(items) - 2) - 5;
  items[count - 1] = forwardLink(count - 1, padding + spare);
  const linkBytes = bytesOf(items) - 2;
  expect(linkBytes).toBeLessThanOrEqual(room);
  expect(room - linkBytes).toBeLessThan(bytesOf({ omittedEntryCount: count }));
  const assets = [missingAsset('a.png'), missingAsset('b.png')];
  const answer = withinLinksBudget(toolResult({ items, assets })).structuredContent as Record<
    string,
    unknown
  >;
  expect(answer.items).toEqual(items);
  expect(answer.omittedEntryCount).toBeUndefined();
  expect(answer.assets).toEqual([]);
  expect(answer.omittedAssetCount).toBe(2);
  expect(bytesOf(answer)).toBeLessThanOrEqual(BUDGET);
});

test('a cut link list keeps the assets that still fit and counts both cuts', () => {
  const count = 400;
  const layout = (padding: number) => {
    const items = Array.from({ length: count }, (_, index) => forwardLink(index, padding));
    const rowBytes = bytesOf(items[0]);
    const frame = bytesOf({
      items: [],
      omittedEntryCount: count,
      assets: [],
      omittedAssetCount: 2,
    });
    const kept = Math.floor((BUDGET - frame + 1) / (rowBytes + 1));
    return { items, kept, room: BUDGET - frame - (kept * rowBytes + kept - 1) };
  };
  const { items, kept, room } =
    Array.from({ length: 200 }, (_, extra) => layout(1000 + extra)).find(
      (candidate) => candidate.room >= 400,
    ) ?? expect.unreachable('some title length leaves room for one asset');
  const assets = [sizedAsset(room, 'a'), sizedAsset(room, 'b')];
  const answer = withinLinksBudget(toolResult({ items, assets })).structuredContent as Record<
    string,
    unknown
  >;
  expect(answer.items).toEqual(items.slice(0, kept));
  expect(answer.omittedEntryCount).toBe(count - kept);
  expect(answer.assets).toEqual([assets[0]]);
  expect(answer.omittedAssetCount).toBe(1);
  expect(bytesOf(answer)).toBeLessThanOrEqual(BUDGET);
});

test('a second pass over an already cut answer adds to its omission counts and keeps both channels equal', () => {
  const items = Array.from({ length: 300 }, (_, index) => orphan(index));
  const result = withinLinksBudget(
    toolResult({ items, omittedEntryCount: 7, brainSkills: { skills: [], read: 'r'.repeat(900) } }),
  );
  const answer = result.structuredContent as { items: unknown[]; omittedEntryCount: number };
  expect(answer.items.length + answer.omittedEntryCount).toBe(307);
  expect(answer.items).toEqual(items.slice(0, answer.items.length));
  expect(bytesOf(answer)).toBeLessThanOrEqual(BUDGET);
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
});

test('a backlink answer whose fixed fields alone exceed the budget is refused as too large an output', () => {
  const result = withinLinksBudget(
    toolResult({
      items: [],
      unindexedDocuments: [parked(0, 'n'.repeat(BUDGET + 1))],
      unindexedDocumentCount: 1,
    }),
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'output-too-large', retryable: false },
  });
  expect(JSON.stringify(result.structuredContent)).not.toMatch(/rename/i);
  expect(bytesOf(result.structuredContent)).toBeLessThan(1024);
});

test('the smallest reply counts only the omission fields it sends', () => {
  const fixed = (path: string) => ({
    unindexedDocuments: [parked(0, path)],
    unindexedDocumentCount: 1,
  });
  const smallest = { ...fixed('p'), items: [], omittedEntryCount: 1, assets: [] };
  const padded = fixed(`p${'s'.repeat(BUDGET - bytesOf(smallest))}`);
  expect(bytesOf({ ...smallest, ...padded })).toBe(BUDGET);
  const result = withinLinksBudget(
    toolResult({ ...padded, items: [forwardLink(0, 0)], assets: [] }),
  );
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toEqual({ ...smallest, ...padded });
});

test('a complete link list that fits the budget exactly keeps every entry', () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const items = Array.from({ length: 200 }, (_, index) => orphan(index));
  const short = 256 * 1024 - bytes({ items });
  const last = items.at(-1);
  if (last === undefined) throw new Error('Expected entries');
  items[items.length - 1] = { ...last, title: last.title + 'x'.repeat(short) };
  const result = toolResult({ items });
  expect(bytes(result.structuredContent)).toBe(256 * 1024);
  expect(withinLinksBudget(result)).toBe(result);
});
