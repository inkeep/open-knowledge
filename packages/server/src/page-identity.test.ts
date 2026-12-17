import { describe, expect, test } from 'vitest';
import {
  extractDeclaredPageTitle,
  extractFirstHeading,
  extractPageAliases,
  extractPageIcon,
  extractPageIdentity,
  extractPageTitle,
  parseFrontmatterMetadata,
} from './page-identity.ts';

describe('extractPageIdentity', () => {
  test('uses frontmatter title and aliases as reusable match labels', () => {
    const content = [
      '---',
      'title: Project Alpha',
      'aliases:',
      '  - Alpha Project',
      '  - "Project, A"',
      '---',
      '',
      '# Different Heading',
      '',
      'Body.',
    ].join('\n');

    expect(extractPageIdentity(content, 'project-alpha')).toEqual({
      documentPath: 'project-alpha',
      title: 'Project Alpha',
      aliases: ['Alpha Project', 'Project, A'],
      matchLabels: ['Project Alpha', 'Alpha Project', 'Project, A'],
      normalizedMatchLabels: ['project-alpha', 'alpha-project', 'project-a'],
    });
  });

  test('reuses shared slug normalization for match-label comparisons', () => {
    const content = [
      '---',
      'title: Café Menu',
      'aliases:',
      '  - Cafe Menu',
      '  - 東京 2026',
      '---',
      '',
      'Body.',
    ].join('\n');

    expect(extractPageIdentity(content, 'cafe-menu')).toEqual({
      documentPath: 'cafe-menu',
      title: 'Café Menu',
      aliases: ['Cafe Menu', '東京 2026'],
      matchLabels: ['Café Menu', 'Cafe Menu', '東京 2026'],
      normalizedMatchLabels: ['cafe-menu', '東京-2026'],
    });
  });
});

describe('extractPageIdentity — fence trailing whitespace (fm-delimiter hazard)', () => {
  test('title and aliases survive trailing spaces on both fence lines', () => {
    const content = [
      '--- ',
      'title: Project Alpha',
      'aliases:',
      '  - Alpha Project',
      '--- ',
      '',
      '# Different Heading',
      '',
      'Body.',
    ].join('\n');

    const identity = extractPageIdentity(content, 'project-alpha');
    expect(identity.title).toBe('Project Alpha');
    expect(identity.aliases).toEqual(['Alpha Project']);
    expect(identity.matchLabels).toEqual(['Project Alpha', 'Alpha Project']);
  });

  test('extractPageTitle reads the frontmatter title under a trailing-tab closing fence', () => {
    const content = '---\ntitle: Tab Fence\n---\t\n\nBody.';
    expect(extractPageTitle(content, 'fallback-name')).toBe('Tab Fence');
  });

  test('a leading space before the opening fence still disqualifies the block', () => {
    const content = ' ---\ntitle: Not FM\n---\n\n# Heading\n';
    expect(extractPageTitle(content, 'fallback-name')).toBe('Heading');
  });
});

describe('extractPageAliases', () => {
  test('supports inline alias arrays and exact deduplication', () => {
    const content = ['---', 'aliases: ["Alpha", "Project, A", "Alpha"]', '---', '', 'Body.'].join(
      '\n',
    );

    expect(extractPageAliases(content)).toEqual(['Alpha', 'Project, A']);
  });
});

describe('parseFrontmatterMetadata', () => {
  test('extracts all fields from valid frontmatter', () => {
    const raw = [
      '---',
      'title: Vector Search',
      'description: How vector search works',
      'tags: [retrieval, embeddings, ANN]',
      'category: method',
      'cluster: retrieval',
      '---',
    ].join('\n');

    expect(parseFrontmatterMetadata(raw)).toEqual({
      cluster: 'retrieval',
      category: 'method',
      tags: ['retrieval', 'embeddings', 'ANN'],
    });
  });

  test('returns undefined for missing individual fields', () => {
    const raw = ['---', 'title: Some Page', 'cluster: planning', '---'].join('\n');

    const result = parseFrontmatterMetadata(raw);
    expect(result.cluster).toBe('planning');
    expect(result.category).toBeUndefined();
    expect(result.tags).toBeUndefined();
  });

  test('handles block array syntax for tags', () => {
    const raw = [
      '---',
      'tags:',
      '  - memory',
      '  - consolidation',
      '  - long-term',
      'category: concept',
      '---',
    ].join('\n');

    const result = parseFrontmatterMetadata(raw);
    expect(result.tags).toEqual(['memory', 'consolidation', 'long-term']);
    expect(result.category).toBe('concept');
  });

  test('handles inline array syntax for tags', () => {
    const raw = ['---', 'tags: [sparse, dense, hybrid]', 'cluster: retrieval', '---'].join('\n');

    expect(parseFrontmatterMetadata(raw).tags).toEqual(['sparse', 'dense', 'hybrid']);
  });

  test('handles empty frontmatter without throwing', () => {
    expect(parseFrontmatterMetadata('')).toEqual({
      cluster: undefined,
      category: undefined,
      tags: undefined,
    });

    expect(parseFrontmatterMetadata('---\n---')).toEqual({
      cluster: undefined,
      category: undefined,
      tags: undefined,
    });
  });

  test('handles malformed YAML without throwing', () => {
    const raw = '---\nthis is not: valid: yaml: at all\n---';
    const result = parseFrontmatterMetadata(raw);
    expect(result.cluster).toBeUndefined();
    expect(result.category).toBeUndefined();
    expect(result.tags).toBeUndefined();
  });

  test('handles quoted scalar values', () => {
    const raw = ['---', 'cluster: "long-term-memory"', "category: 'concept'", '---'].join('\n');

    expect(parseFrontmatterMetadata(raw)).toEqual({
      cluster: 'long-term-memory',
      category: 'concept',
      tags: undefined,
    });
  });

  test('handles tags with quoted items', () => {
    const raw = ['---', 'tags: ["graph theory", \'knowledge bases\', plain]', '---'].join('\n');

    expect(parseFrontmatterMetadata(raw).tags).toEqual([
      'graph theory',
      'knowledge bases',
      'plain',
    ]);
  });

  test('returns undefined for empty tags array', () => {
    const raw = ['---', 'tags: []', '---'].join('\n');
    expect(parseFrontmatterMetadata(raw).tags).toBeUndefined();
  });

  test('handles frontmatter without delimiters', () => {
    const raw = 'cluster: evaluation\ncategory: benchmark';
    const result = parseFrontmatterMetadata(raw);
    expect(result.cluster).toBe('evaluation');
    expect(result.category).toBe('benchmark');
  });
});

describe('extractPageTitle', () => {
  test('falls through to the first body heading when frontmatter has no title', () => {
    const content = '---\nauthor: Alice\n---\n\n# First Heading\n\nBody.';

    expect(extractPageTitle(content, 'project-alpha')).toBe('First Heading');
  });

  test('falls through to the filename when there is no title or heading', () => {
    expect(extractPageTitle('Plain body text.', 'project-alpha')).toBe('project-alpha');
  });

  test('returns the frontmatter title when present', () => {
    const content = '---\ntitle: My Great Page\nauthor: Alice\n---\n\n# Different Heading\n\nBody.';
    expect(extractPageTitle(content, 'my-great-page')).toBe('My Great Page');
  });

  test('trims whitespace from the frontmatter title', () => {
    const content = '---\ntitle:   Trimmed Title   \n---\n\nBody.';
    expect(extractPageTitle(content, 'filename')).toBe('Trimmed Title');
  });

  test('falls through to the heading when there is no frontmatter', () => {
    expect(extractPageTitle('# Just a Heading\n\nBody text here.', 'filename')).toBe(
      'Just a Heading',
    );
  });

  test('falls through to the filename for an empty file', () => {
    expect(extractPageTitle('', 'empty-doc')).toBe('empty-doc');
  });

  test('does not pick up title: in the body outside frontmatter', () => {
    const content = 'No frontmatter here.\n\ntitle: This is in the body.\n\n# Real Heading\n';
    expect(extractPageTitle(content, 'filename')).toBe('Real Heading');
  });

  test('frontmatter with no closing delimiter falls through to the heading', () => {
    const content = '---\ntitle: Orphaned\n\n# Heading\n\nBody.';
    expect(extractPageTitle(content, 'filename')).toBe('Heading');
  });

  test('only a level-one heading is used as the title', () => {
    const content = '## Second Level\n\n### Third Level\n\nBody.';
    expect(extractPageTitle(content, 'filename')).toBe('filename');
  });

  test('picks up a level-one heading that follows frontmatter', () => {
    const content = '---\ndate: 2026-01-01\n---\n\n# Actual Title\n\nContent.';
    expect(extractPageTitle(content, 'filename')).toBe('Actual Title');
  });

  test('strips double quotes from the frontmatter title', () => {
    const content = '---\ntitle: "Quoted: Title"\n---\n\nBody.';
    expect(extractPageTitle(content, 'filename')).toBe('Quoted: Title');
  });

  test('strips single quotes from the frontmatter title', () => {
    const content = "---\ntitle: 'Single Quoted'\n---\n\nBody.";
    expect(extractPageTitle(content, 'filename')).toBe('Single Quoted');
  });

  test('does not strip mismatched quotes from the frontmatter title', () => {
    const content = '---\ntitle: "Mismatched\'\n---\n\nBody.';
    expect(extractPageTitle(content, 'filename')).toBe('"Mismatched\'');
  });
});

describe('extractDeclaredPageTitle', () => {
  test('returns the frontmatter title over the first heading', () => {
    expect(extractDeclaredPageTitle('---\ntitle: "Declared"\n---\n\n# Heading\n')).toBe('Declared');
  });

  test('returns the first level-one heading when frontmatter declares no title', () => {
    expect(extractDeclaredPageTitle('---\nicon: x\n---\n\n## Sub\n\n# Heading\n')).toBe('Heading');
  });

  test('declares nothing when there is neither a frontmatter title nor a level-one heading', () => {
    expect(extractDeclaredPageTitle('## Only a subheading\n\nBody.')).toBeUndefined();
    expect(extractDeclaredPageTitle('')).toBeUndefined();
    expect(extractDeclaredPageTitle('---\ntitle: ""\n---\n\nBody.')).toBeUndefined();
  });

  test('declares an empty title for a whitespace-only level-one heading, as extractPageTitle does', () => {
    expect(extractDeclaredPageTitle('#   \n\nBody.')).toBe('');
    expect(extractPageTitle('#   \n\nBody.', 'filename')).toBe('');
  });

  test('truncates a long declared title to the document title limit', () => {
    const title = extractDeclaredPageTitle(`# ${'a'.repeat(5000)}\n`);
    expect(title).toBe('a'.repeat(4096));
  });

  test('truncates the filename fallback of extractPageTitle to the same limit', () => {
    expect(extractPageTitle('Body.', 'n'.repeat(5000))).toBe('n'.repeat(4096));
  });
});

describe('extractPageIcon', () => {
  test('returns the trimmed scalar emoji from frontmatter', () => {
    const content = '---\ntitle: Notes\nicon: 📝\n---\n\nBody.';
    expect(extractPageIcon(content)).toBe('📝');
  });

  test('returns a quoted scalar with surrounding quotes stripped', () => {
    const content = '---\nicon: "assets/banner.png"\n---\n\nBody.';
    expect(extractPageIcon(content)).toBe('assets/banner.png');
  });

  test('returns single-quoted scalars stripped of quotes', () => {
    const content = "---\nicon: 'https://example.com/img.png'\n---\n";
    expect(extractPageIcon(content)).toBe('https://example.com/img.png');
  });

  test('returns undefined when frontmatter lacks an icon key', () => {
    const content = '---\ntitle: Notes\n---\n\nBody.';
    expect(extractPageIcon(content)).toBeUndefined();
  });

  test('returns undefined when icon is set to an empty string', () => {
    const content = '---\nicon: ""\n---\n\nBody.';
    expect(extractPageIcon(content)).toBeUndefined();
  });

  test('returns undefined when the document has no frontmatter block', () => {
    expect(extractPageIcon('Plain body text.')).toBeUndefined();
  });

  test('does not match an icon key inside the body', () => {
    const content = '---\ntitle: Notes\n---\n\nicon: 🚫\n';
    expect(extractPageIcon(content)).toBeUndefined();
  });

  test('returns undefined when the icon scalar exceeds the 2048-char cap', () => {
    const oversized = 'x'.repeat(3000);
    const content = `---\nicon: ${oversized}\n---\n`;
    expect(extractPageIcon(content)).toBeUndefined();
  });

  test('accepts an icon scalar exactly at the 2048-char cap', () => {
    const exactlyAtCap = 'x'.repeat(2048);
    const content = `---\nicon: ${exactlyAtCap}\n---\n`;
    expect(extractPageIcon(content)).toBe(exactlyAtCap);
  });

  test('returns undefined when icon holds a nested map (graceful degradation)', () => {
    const content = '---\nicon:\n  url: https://example.com/img.png\n  alt: example\n---\n';
    expect(extractPageIcon(content)).toBeUndefined();
  });
});

describe('extractFirstHeading', () => {
  test('returns the H1 text', () => {
    expect(extractFirstHeading('# Someday / Open Loops\n\nBody\n')).toBe('Someday / Open Loops');
  });

  test('returns undefined with no heading, so callers can pick their own last rung', () => {
    expect(extractFirstHeading('just a body\n')).toBeUndefined();
  });

  test('an H2 is not a title', () => {
    expect(extractFirstHeading('## Section\n\nBody\n')).toBeUndefined();
  });

  test('trims, matching the frontmatter scalar reader', () => {
    expect(extractFirstHeading('#   Padded Title   \n')).toBe('Padded Title');
  });

  test('finds an H1 that is not the first line', () => {
    expect(extractFirstHeading('intro paragraph\n\n# Real Title\n')).toBe('Real Title');
  });

  test('takes the FIRST H1 when several exist', () => {
    expect(extractFirstHeading('# One\n\n# Two\n')).toBe('One');
  });
});
