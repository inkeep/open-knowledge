import { stripFrontmatter } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';

describe('applyDiskContentToDoc under the file-watcher origin', () => {
  let doc: Y.Doc;

  beforeEach(() => {
    doc = new Y.Doc();
  });

  afterEach(() => {
    doc.destroy();
  });

  function applyFile(content: string): void {
    doc.transact(() => {
      applyDiskContentToDoc(doc, content);
    }, FILE_WATCHER_ORIGIN);
  }

  function countSourceMutations(apply: () => void): number {
    let mutations = 0;
    const observer = () => {
      mutations++;
    };
    const source = doc.getText('source');
    source.observe(observer);
    try {
      apply();
    } finally {
      source.unobserve(observer);
    }
    return mutations;
  }

  test('frontmatter asymmetry: the fragment gets the body only, Y.Text gets the full content', () => {
    const fullContent = '---\ntitle: Test\ntags: [a, b]\n---\n# Hello\n\nParagraph text.\n';

    applyFile(fullContent);

    const source = doc.getText('source').toString();
    expect(source).toBe(fullContent);
    const { frontmatter } = stripFrontmatter(source);
    expect(frontmatter).toContain('title: Test');
    expect(frontmatter).toContain('---');
    const fragment = doc.getXmlFragment('default').toString();
    expect(fragment).not.toContain('title: Test');
    expect(fragment).not.toContain('tags: [a, b]');
  });

  test('repeated apply with identical frontmatter content does not mutate Y.Text', () => {
    const content = '---\ntitle: Stable\nstatus: draft\n---\n# Body\n';
    applyFile(content);

    expect(countSourceMutations(() => applyFile(content))).toBe(0);
  });

  test('malformed YAML round-trips into Y.Text verbatim', () => {
    const malformed = '---\ntitle: [unterminated\nstatus: published\n---\n# Body\n';

    applyFile(malformed);

    expect(doc.getText('source').toString()).toBe(malformed);
  });

  test('frontmatter indentation is preserved verbatim', () => {
    applyFile('---\ntags:\n  - characters\n  - air-nomads\n---\n\n# Aang\n');

    const { frontmatter } = stripFrontmatter(doc.getText('source').toString());
    expect(frontmatter).toBe('---\ntags:\n  - characters\n  - air-nomads\n---\n');
  });

  test('a document-start thematic break survives in Y.Text with no canonicalizing write-back', () => {
    applyFile('---\n');

    expect(doc.getText('source').toString()).toBe('---\n');
  });

  test('re-applying unchanged body content skips the Y.Text delete and insert', () => {
    const content = '# Hello\n\nWorld\n';
    applyFile(content);
    expect(doc.getText('source').toString()).toBe(content);

    expect(countSourceMutations(() => applyFile(content))).toBe(0);
  });
});
