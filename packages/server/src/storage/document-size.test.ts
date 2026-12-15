import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from '../bridge-intake.ts';
import { appliedUpdateStateGrowthBound } from './document-size.ts';
import type { StateGrowth } from './providers.ts';

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const stateBytes = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc).byteLength;

test('no applied update grows the encoded state past its bound', () => {
  const random = seeded(11897);
  const pick = (n: number) => Math.floor(random() * n);
  const local = new Y.Doc();
  const peer = new Y.Doc();
  let checked = 0;
  let worstRatio = 0;
  for (let step = 0; step < 1500; step++) {
    const actor = random() < 0.3 ? peer : local;
    const other = actor === local ? peer : local;
    Y.applyUpdate(actor, Y.encodeStateAsUpdate(other, Y.encodeStateVector(actor)));
    const text = actor.getText('source');
    const fragment = actor.getXmlFragment('default');
    const before = stateBytes(actor);
    const updates: Uint8Array[] = [];
    const listen = (update: Uint8Array) => updates.push(update);
    actor.on('update', listen);
    actor.transact(() => {
      const operations = 1 + pick(4);
      for (let i = 0; i < operations; i++) {
        const choice = random();
        if (choice < 0.4 || text.length === 0) {
          text.insert(pick(text.length + 1), 'x'.repeat(1 + pick(40)));
        } else if (choice < 0.7) {
          const at = pick(text.length);
          text.delete(at, 1 + pick(Math.min(30, text.length - at)));
        } else if (choice < 0.85) {
          const at = pick(text.length);
          text.format(at, 1 + pick(Math.min(20, text.length - at)), {
            bold: random() < 0.5 || null,
          });
        } else if (choice < 0.95 || fragment.length === 0) {
          const paragraph = new Y.XmlElement(random() < 0.5 ? 'paragraph' : 'heading');
          paragraph.insert(0, [new Y.XmlText('y'.repeat(1 + pick(30)))]);
          fragment.insert(pick(fragment.length + 1), [paragraph]);
        } else {
          fragment.delete(pick(fragment.length), 1);
        }
      }
    });
    actor.off('update', listen);
    for (const update of updates) {
      const growth = stateBytes(actor) - before;
      const bound = appliedUpdateStateGrowthBound(update);
      expect(growth, `step ${step}`).toBeLessThanOrEqual(bound);
      if (growth > 0) worstRatio = Math.max(worstRatio, growth / bound);
      checked++;
    }
    const remoteBefore = stateBytes(other);
    const remote = Y.encodeStateAsUpdate(actor, Y.encodeStateVector(other));
    Y.applyUpdate(other, remote);
    expect(stateBytes(other) - remoteBefore, `remote step ${step}`).toBeLessThanOrEqual(
      appliedUpdateStateGrowthBound(remote),
    );
  }
  expect(checked).toBeGreaterThan(1000);
  expect(worstRatio).toBeGreaterThan(0);
});

test('an update that deletes many separate ranges grows the encoded state by no more than its bound', () => {
  const local = new Y.Doc();
  const peer = new Y.Doc();
  const text = local.getText('source');
  text.insert(0, 'abcd'.repeat(400));
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(local));
  const before = stateBytes(local);
  const updates: Uint8Array[] = [];
  local.on('update', (update: Uint8Array) => updates.push(update));
  local.transact(() => {
    for (let at = text.length - 2; at > 0; at -= 4) text.delete(at, 1);
  });
  const [update] = updates;
  if (update === undefined) throw new Error('the deletions emitted no update');
  const ranges = [...Y.decodeUpdate(update).ds.clients.values()].reduce(
    (count, deleted) => count + deleted.length,
    0,
  );
  expect(ranges).toBeGreaterThanOrEqual(300);
  expect(stateBytes(local) - before).toBeLessThanOrEqual(appliedUpdateStateGrowthBound(update));
  const remoteBefore = stateBytes(peer);
  Y.applyUpdate(peer, update);
  expect(stateBytes(peer) - remoteBefore).toBeLessThanOrEqual(
    appliedUpdateStateGrowthBound(update),
  );
});

const HEADING = (r: () => number) => `# Heading ${Math.floor(r() * 1000)}\n\n`;

const DENSE_BLOCKS = [
  HEADING,
  () => '#\n\n',
  () => '| a | b | c |\n| - | - | - |\n| 1 | 2 | 3 |\n| | | |\n|x|y|z|\n\n',
  () => '|||\n|-|-|\n|||\n|||\n\n',
  (r: () => number) =>
    `[a](https://example.test/${Math.floor(r() * 1e6)}) [b](https://example.test/b) [c](c)\n\n`,
  (r: () => number) =>
    `**b** *i* ~~s~~ \`c\` ***bi*** **${Math.floor(r() * 1e4)}** *x* **y** _z_\n\n`,
  (r: () => number) =>
    `2026-11-16T00:${String(Math.floor(r() * 60)).padStart(2, '0')}:00Z run ${Math.floor(r() * 1e6)} finished with status ok\n\n`,
  () => '- a\n  - b\n    - c\n      - d\n        - e\n- f\n\n',
  () => '> > > > deep\n\n',
  () => 'line one  \nline two  \nline three\n\n',
  () => 'inline $x^2$ and $y_1$ math\n\n',
  () => '![alt](image.png) ![b](b.png)\n\n',
  (r: () => number) => `[[Wiki ${Math.floor(r() * 100)}]] #tag ${Math.floor(r() * 100)}\n\n`,
  () => '1. one\n2. two\n3. three\n\n',
  () => '```ts\nconst value = 1;\n```\n\n',
  () => '- [ ] todo\n- [x] done\n\n',
];

function denseMarkdown(random: () => number, blocks: number): string {
  let out = '';
  for (let i = 0; i < blocks; i++)
    out += (DENSE_BLOCKS[Math.floor(random() * DENSE_BLOCKS.length)] ?? HEADING)(random);
  return out;
}

function liveAgentPage(random: () => number): Y.Doc {
  const live = new Y.Doc();
  live.clientID = 2 ** 48 + Math.floor(random() * 2 ** 48);
  const padding = live.getText('padding');
  padding.insert(0, 'x'.repeat(1 << 21));
  padding.delete(0, padding.length);
  return live;
}

test('a tail append grows the encoded state by no more than the growth it admits', () => {
  const random = seeded(11897);
  let admittedAppends = 0;
  let unboundedWrites = 0;
  for (let round = 0; round < 12; round++) {
    const live = liveAgentPage(random);
    composeAndWriteRawBody(
      live,
      denseMarkdown(random, 20 + Math.floor(random() * 200)),
      'agent',
      undefined,
      undefined,
      undefined,
      live,
    );
    for (let append = 0; append < 12; append++) {
      const kept = live.getText('source').toString().replace(/\n+$/, '');
      const next = `${kept}\n\n${denseMarkdown(random, 1 + Math.floor(random() * 40))}`;
      const admitted: StateGrowth[] = [];
      const before = stateBytes(live);
      composeAndWriteRawBody(live, next, 'agent', undefined, undefined, undefined, live, {
        admit: (_source, stateGrowth) => admitted.push(stateGrowth),
      });
      const [growth] = admitted;
      expect(admitted, `round ${round} append ${append}`).toHaveLength(1);
      if (growth === 'unbounded') {
        unboundedWrites++;
        continue;
      }
      expect(stateBytes(live) - before, `round ${round} append ${append}`).toBeLessThanOrEqual(
        growth ?? 0,
      );
      admittedAppends++;
    }
    live.destroy();
  }
  expect(admittedAppends).toBeGreaterThan(100);
  expect(unboundedWrites).toBe(0);
});

test('a long append of dense blocks grows the encoded state by no more than the growth it admits', () => {
  const live = liveAgentPage(seeded(2026));
  composeAndWriteRawBody(live, '# Title\n\nBody\n', 'agent', undefined, undefined, undefined, live);
  const next = `${live.getText('source').toString().replace(/\n+$/, '')}\n\n${'#\n\n'.repeat(4000)}`;
  const admitted: StateGrowth[] = [];
  const before = stateBytes(live);

  composeAndWriteRawBody(live, next, 'agent', undefined, undefined, undefined, live, {
    admit: (_source, stateGrowth) => admitted.push(stateGrowth),
  });

  const [growth] = admitted;
  if (typeof growth !== 'number') throw new Error(`the append was not measured: ${growth}`);
  expect(live.getXmlFragment('default').length).toBeGreaterThan(4000);
  expect(stateBytes(live) - before).toBeLessThanOrEqual(growth);
  live.destroy();
});

test('a long paragraph appended at the tail grows the encoded state by no more than the growth it admits', () => {
  const live = liveAgentPage(seeded(2027));
  composeAndWriteRawBody(live, '# Title\n\nBody\n', 'agent', undefined, undefined, undefined, live);
  const paragraph = 'word '.repeat(40_000).trimEnd();
  const next = `${live.getText('source').toString().replace(/\n+$/, '')}\n\n${paragraph}`;
  const admitted: StateGrowth[] = [];
  const before = stateBytes(live);

  composeAndWriteRawBody(live, next, 'agent', undefined, undefined, undefined, live, {
    admit: (_source, stateGrowth) => admitted.push(stateGrowth),
  });

  const [growth] = admitted;
  if (typeof growth !== 'number') throw new Error(`the append was not measured: ${growth}`);
  expect(live.getXmlFragment('default').toString()).toContain(paragraph);
  expect(stateBytes(live) - before).toBeLessThanOrEqual(growth);
  live.destroy();
});

test('every write the tail path cannot derive asks for an exact measurement before changing the page', () => {
  const live = liveAgentPage(seeded(7));
  composeAndWriteRawBody(live, '# Title\n\nBody\n', 'agent', undefined, undefined, undefined, live);
  const current = live.getText('source').toString();
  const writes = {
    prepend: `Before\n\n${current}`,
    patch: current.replace('Body', 'Changed body'),
    'reference definition': `${current}\n[r]: https://example.test/r\n`,
    footnote: `${current}\nNote[^1]\n`,
    'closing html': `${current}\n</div>\n`,
    frontmatter: `---\ntitle: New\n---\n${current}`,
  };
  for (const [kind, next] of Object.entries(writes)) {
    const before = Y.encodeStateAsUpdate(live);
    expect(() =>
      composeAndWriteRawBody(live, next, 'agent', undefined, undefined, undefined, live, {
        admit: (_source, stateGrowth) => {
          if (stateGrowth === 'unbounded') throw new Error(`refused ${kind}`);
        },
      }),
    ).toThrow(`refused ${kind}`);
    expect(Y.encodeStateAsUpdate(live), kind).toEqual(before);
  }
  live.destroy();
});
