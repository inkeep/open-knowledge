import { parseSync } from '@slidev/parser/core';
import { describe, expect, it } from 'vitest';
import {
  withCharacterReadLimit,
  withLineSplitLimit,
  withTagSearchLimit,
} from './admission.test-helper.ts';
import { admitDeck } from './admission.ts';

const envelope = (content: string) => ({
  projectId: 'project-a',
  docId: 'doc-a',
  epoch: 'epoch-a',
  seq: 1,
  name: 'deck',
  content,
  assets: [],
});

describe('constrained Slidev admission', () => {
  it.each(['+2', '1e1', '0x10', ' 2 ', '2.0'])(
    'refuses non-decimal click values without changing the source: %s',
    (at) => {
      const source = envelope(`---\nslides: true\n---\n<v-click at="${at}">Reveal</v-click>\n`);
      const bytes = source.content;
      expect(() => admitDeck(source)).toThrow('syntax');
      expect(source.content).toBe(bytes);
    },
  );
  it.each([
    [
      'more than 256 slides',
      envelope(`---\nslides: true\n---\n${'# Slide\n\n---\n\n'.repeat(256)}# Last\n`),
      'limit',
    ],
    [
      'two assets at one path',
      {
        ...envelope('---\nslides: true\n---\n# Deck\n'),
        assets: [0, 1].map(() => ({
          path: '/assets/pixel.png',
          mediaType: 'image/png',
          references: [],
          base64: '',
        })),
      },
      'asset',
    ],
  ])('refuses a deck with %s without pointing at a source position', (_name, source, code) => {
    try {
      admitDeck(source);
      throw new Error('Admission unexpectedly passed');
    } catch (error) {
      expect((error as { diagnostic: unknown }).diagnostic).toEqual({ code });
    }
  });
  it('admits bounded decimal click values', () => {
    const source = envelope('---\nslides: true\n---\n<v-click at="2">Reveal</v-click>\n');
    expect(admitDeck(source)).toEqual(source);
  });
  it.each([`${'x'.repeat(127)}😀`, 'key\u202e', 'a b', 'https://example.test/key'])(
    'omits an unsafe frontmatter key without changing source bytes: %s',
    (key) => {
      const source = envelope(`---\nslides: true\n${JSON.stringify(key)}: refused\n---\n# Deck\n`);
      const bytes = source.content;
      try {
        admitDeck(source);
        throw new Error('Admission unexpectedly passed');
      } catch (error) {
        expect(error).toMatchObject({ diagnostic: { code: 'frontmatter' } });
        expect((error as { diagnostic: { field?: string } }).diagnostic.field).toBeUndefined();
      }
      expect(source.content).toBe(bytes);
    },
  );
  it.each([
    ['layout: image-right', 'layout'],
    ['src: other.md', 'src'],
  ])('names the refused frontmatter field without changing the input', (field, name) => {
    const source = envelope(`---\nslides: true\n${field}\n---\n# Deck\n`);
    try {
      admitDeck(source);
      throw new Error('Admission unexpectedly passed');
    } catch (error) {
      expect(error).toMatchObject({ diagnostic: { code: 'frontmatter', field: name } });
    }
    expect(source.content).toContain(field);
  });
  it('does not exempt text split out of an inline-code span by table pipes', () => {
    const content =
      '---\nslides: true\n---\n| A | B | C | D |\n| --- | --- | --- | --- |\n| `x | {{title}} ` | y | z |';
    expect(() => admitDeck(envelope(content))).toThrow('syntax');
  });
  it.each([
    '| A | B |\n| --- | --- |\n| `x \\| {{title}}` | y |',
    '| A | B |\n| --- | --- |\n| `{{title}}` | y |',
    '```text\n| A | B |\n| --- | --- |\n| `x | {{title}} ` |\n```',
  ])('keeps code protected in supported table and fence contexts: %s', (body) => {
    const content = `---\nslides: true\n---\n${body}`;
    expect(admitDeck(envelope(content)).content).toBe(content);
  });
  it('resolves duplicate image definitions to the first definition', () => {
    const content =
      '---\nslides: true\n---\n![image][same]\n\n[same]: first.png\n[same]: second.png';
    const first = {
      path: '/assets/first.png',
      mediaType: 'image/png',
      references: ['first.png'],
      base64: 'aGVsbG8=',
    };
    expect(admitDeck({ ...envelope(content), assets: [first] }).content).toBe(content);
    expect(() =>
      admitDeck({ ...envelope(content), assets: [{ ...first, references: ['second.png'] }] }),
    ).toThrow('asset');
  });
  it.each([
    ['$', '{{title}}', '$'].join(''),
    '$<Widget/>$',
    '$$\n{{title}}\n$$',
    '$$\n<Widget/>\n$$',
  ])('inspects math values independently of delimiter and metadata guards: %s', (body) => {
    expect(() => admitDeck(envelope(`---\nslides: true\n---\n${body}`))).toThrow('syntax');
  });
  it.each([
    'flowchart-elk LR\n A --> B',
    '---\nconfig:\n  layout: elk\n---\nflowchart LR\n A --> B',
    '%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%\nflowchart LR\n A --> B',
    '%% note\n\n  \t Flowchart-ELK LR\n A --> B',
    'flowchart LR\r  flowchart-elk TB',
  ])('refuses unsupported ELK layouts without changing source: %s', (diagram) => {
    const content = `---\nslides: true\n---\n\`\`\`mermaid\n${diagram}\n\`\`\``;
    const source = envelope(content);
    expect(() => admitDeck(source)).toThrow('syntax');
    expect(source.content).toBe(content);
  });
  it.each([
    '$ E = mc^2 $',
    '$\tE = mc^2\t$',
    '$ E = mc^2$',
    '$E = mc^2 $',
    '$E = mc^2$2',
    '$ {{title}} $',
    '$ <Widget/> $',
    '$$ {title}\nE = mc^2\n$$',
  ])('refuses ambiguous math without compiling it: %s', (body) => {
    const content = `---\nslides: true\n---\n${body}`;
    const source = envelope(content);
    expect(() => admitDeck(source)).toThrow('syntax');
    expect(source.content).toBe(content);
  });

  it.each([
    '$E = mc^2$',
    '$$E = mc^2$$',
    '$$\nE = mc^2\n$$',
    '$\\frac{a}{b}$',
    '$x < y$',
    '$$\na <b <c\n$$',
    '\\$5 and \\$10',
  ])('preserves ordinary math and escaped currency: %s', (body) => {
    const content = `---\nslides: true\n---\n${body}`;
    expect(admitDeck(envelope(content)).content).toBe(content);
  });

  it.each(['javascript:alert', 'data:text/plain,hello', 'file:///secret'])(
    'refuses an unapproved link scheme: %s',
    (href) => {
      expect(() => admitDeck(envelope(`---\nslides: true\n---\n[Link](${href})`))).toThrow(
        'syntax',
      );
    },
  );

  it('applies the same syntax boundary to speaker notes', () => {
    expect(() =>
      admitDeck(envelope('---\nslides: true\n---\n# Deck\n<!--\n$ {{title}} $\n-->')),
    ).toThrow('syntax');
  });
  it('preserves supported source bytes and slide frontmatter', () => {
    const content =
      '---\nslides: true\ntheme: default\n---\n# Deck\n\n---\nlayout: center\n---\n# Second\n\n<v-clicks>\n\n- First\n- Second\n\n</v-clicks>\n';
    expect(admitDeck(envelope(content)).content).toBe(content);
  });

  it.each([
    ['---\nslides: true\ntheme: evil\n---\n# Deck', 'frontmatter'],
    ['---\nslides: true\naddons: [evil]\n---\n# Deck', 'frontmatter'],
    ['---\nslides: true\n---\n<script setup>fetch("/secrets")</script>', 'syntax'],
    ['---\nslides: true\n---\n{{globalThis.fetch("/secrets")}}', 'syntax'],
    ['---\nslides: true\n---\n<img src=x onerror=alert(1)>', 'syntax'],
    ['---\nslides: true\n---\n<v-clicks @click="attack()">Hello</v-clicks>', 'syntax'],
    ['---\nslides: true\n---\n<<< @/secret.txt', 'syntax'],
    ['---\nslides: true\n---\nNormal text\n<<< @/secret.txt', 'syntax'],
    ['---\nslides: true\n---\n```plantuml\nAlice -> Bob\n```', 'syntax'],
    ['---\nslides: true\n---\n![secret](/@fs/secret)', 'asset'],
    ['---\nslides: true\n---\n![external](https://example.com/a.png)', 'asset'],
    ['---\nslides: true\n---\n---\nsrc: other.md\n---\n', 'frontmatter'],
    ['---\nslides: true\n---\n```ts {monaco}\nalert(1)\n```', 'syntax'],
  ])('rejects executable or unapproved dependencies without source changes', (content, reason) => {
    const source = envelope(content);
    expect(() => admitDeck(source)).toThrow(reason);
    expect(source.content).toBe(content);
  });

  it('accepts code as inert displayed text', () => {
    const content = '---\nslides: true\n---\n# Example\n\n```html\n<script>alert(1)</script>\n```';
    expect(admitDeck(envelope(content)).content).toBe(content);
  });

  it.each(['src: ../../private.md', 'layout: iframe\nurl: https://example.com', 'addons: [evil]'])(
    'rejects the actual Slidev fenced YAML frontmatter structure: %s',
    (frontmatter) => {
      const content = `---\nslides: true\n---\n# First\n\n---\n\n\`\`\`yaml\n${frontmatter}\n\`\`\`\n# Second`;
      const parsed = parseSync(content, 'slides.md');
      expect(parsed.slides[1].frontmatter).toMatchObject(
        frontmatter.startsWith('src') ? { src: '../../private.md' } : {},
      );
      expect(() => admitDeck(envelope(content))).toThrow('frontmatter');
    },
  );

  it('admits math, Mermaid and declarative code highlights without source rewriting', () => {
    const content =
      '---\nslides: true\n---\n# Math\n\n$E = mc^2$\n\n```mermaid\nflowchart LR\n A --> B\n```\n\n```ts {1,3-5}\nconst a = 1\n```';
    expect(admitDeck(envelope(content)).content).toBe(content);
    expect(admitDeck(envelope(content.replace('A --> B', 'A[elk] --> B'))).content).toContain(
      'A[elk]',
    );
  });
  it('locates executable syntax and preserves the rejected source', () => {
    const content = '---\nslides: true\n---\n# Heading\n\n<script setup>attack()</script>';
    const source = envelope(content);
    try {
      admitDeck(source);
      throw new Error('Admission unexpectedly passed');
    } catch (error) {
      expect(error).toMatchObject({ diagnostic: { code: 'syntax', line: 6, column: 1 } });
    }
    expect(source.content).toBe(content);
  });

  it('accepts only declared same-project raster images', () => {
    const input = {
      ...envelope('---\nslides: true\n---\n![Image](/assets/image.png)'),
      assets: [{ path: '/assets/image.png', mediaType: 'image/png', base64: 'iVBORw0KGgo=' }],
    };
    expect(admitDeck(input).assets).toHaveLength(1);
    const avif = {
      ...envelope('---\nslides: true\n---\n![Image](/assets/image.avif)'),
      assets: [{ path: '/assets/image.avif', mediaType: 'image/avif', base64: 'AAAAGGZ0eXBhdmlm' }],
    };
    expect(admitDeck(avif).assets).toEqual([{ ...avif.assets[0], references: [] }]);
    expect(() =>
      admitDeck({ ...input, assets: [{ ...input.assets[0], path: '../secret' }] }),
    ).toThrow();
    expect(() =>
      admitDeck({ ...input, assets: [{ ...input.assets[0], mediaType: 'image/svg+xml' }] }),
    ).toThrow();
  });
});

describe('admission cost on collaborator-sized decks', () => {
  const limit = 1_000_000;
  const head = '---\nslides: true\n---\n';
  const fill = (prefix: string, unit: string, suffix: string) => {
    const room = limit - head.length - prefix.length - suffix.length;
    return `${head}${prefix}${unit.repeat(Math.floor(room / unit.length))}${'x'.repeat(room % unit.length)}${suffix}`;
  };
  it.each([
    ['Mermaid made of blank lines', fill('```mermaid\nflowchart LR\n A --> B\n', '\n', '\n```')],
    ['display math of unclosed tag starts', fill('$$\n', '<a', '\n$$')],
  ])('admits a %s at the source limit without blocking', (name, content) => {
    expect(content).toHaveLength(limit);
    const [prefix, suffix] =
      name === 'Mermaid made of blank lines' ? ['```mermaid\n', '\n```'] : ['$$\n', '\n$$'];
    const value = content.slice(head.length + prefix.length, -suffix.length);
    const measure =
      name === 'Mermaid made of blank lines' ? withCharacterReadLimit : withTagSearchLimit;
    const reads = measure(value.length, () => {
      expect(admitDeck(envelope(content)).content).toBe(content);
    });
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(
      (name === 'Mermaid made of blank lines' ? 1 : 3) * value.length,
    );
  });

  it('settles a deck made of blank-line separated block HTML at the source limit', () => {
    const content = fill('', '<div>x</div>\n\n', '');
    expect(content).toHaveLength(limit);
    const units = withLineSplitLimit(content, () => {
      expect(() => admitDeck(envelope(content))).toThrow('Slide preview refused: syntax');
    });
    expect(units).toBeGreaterThan(0);
    expect(units).toBeLessThanOrEqual(16 * content.length);
  });
});

it('preserves math tag admission across partial tag starts', () => {
  for (const prefix of ['', 'text ', '> ', '\n']) {
    for (const start of ['<', '</', '<<', '</<', '<//', '< ']) {
      for (const letter of ['@', 'A', 'Z', '[', '`', 'a', 'z', '{', '1', 'é']) {
        for (const suffix of ['', '>', ' text', '\n>']) {
          const value = `${prefix}${start}${letter}${suffix}`;
          const tag = /<\/?[a-zA-Z]/.exec(value);
          const rejected = tag !== null && value.includes('>', tag.index + tag[0].length);
          const content = `---\nslides: true\n---\n$$\n${value}\n$$`;
          const source = envelope(content);
          if (rejected) expect(() => admitDeck(source), JSON.stringify(value)).toThrow('syntax');
          else expect(admitDeck(source).content, JSON.stringify(value)).toBe(content);
          expect(source.content, JSON.stringify(value)).toBe(content);
        }
      }
    }
  }
});

it('preserves Mermaid ELK admission across whitespace, quoting and word boundaries', () => {
  const spaces = [
    '',
    ' ',
    '\t',
    '\v',
    '\f',
    '\n',
    '\r',
    '\r\n',
    '\u00a0',
    '\u1680',
    ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
    '\u2028',
    '\u2029',
    '\u202f',
    '\u205f',
    '\u3000',
    '\ufeff',
    '\u0085',
    '\u180e',
  ];
  const diagrams = new Set([
    'flowchart-elk',
    'xflowchart-elk',
    'flowchart-elkx',
    'flowchart-elK',
    'layoutlayout:elk',
    'defaultRenderer:layout:elk',
    'layout\nflowchart-elk',
    'layout:\nflowchart-elk',
    'layout : "elk"',
    'layout:""elk',
    'layout"" : elk',
    'layout:elK',
    'layout:elkK',
    'algorithm:elks',
    'A[elk] --> B',
  ]);
  for (const space of spaces) {
    diagrams.add(`${space}FloWchart-ELK!`);
    diagrams.add(`flowchart LR${space}flowchart-elk`);
    for (const key of ['layout', 'defaultRenderer', 'ALGORITHM']) {
      for (const [before, after] of [
        ['', ''],
        ['"', "'"],
        ["'", ''],
        ['', '"'],
      ]) {
        for (const suffix of ['', 'x', '_', '0', 'é', '😀'])
          diagrams.add(`x${key}${before}${space}:${space}${after}ElK${suffix}`);
      }
    }
  }
  for (const diagram of diagrams) {
    const rejected =
      /(?:^|[\n\r\u2028\u2029])[^\S\n\r\u2028\u2029]*flowchart-elk\b/i.test(diagram) ||
      /(?:layout|defaultRenderer|algorithm)["']?\s*:\s*["']?elk\b/i.test(diagram);
    const content = `---\nslides: true\n---\n\`\`\`mermaid\n${diagram}\n\`\`\``;
    const source = envelope(content);
    if (rejected) expect(() => admitDeck(source), JSON.stringify(diagram)).toThrow('syntax');
    else expect(admitDeck(source).content, JSON.stringify(diagram)).toBe(content);
    expect(source.content, JSON.stringify(diagram)).toBe(content);
  }
});
