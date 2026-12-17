import {
  createTagInTextRegex,
  expandTagToHierarchy,
  extractFrontmatterTags,
  stripFrontmatter,
  tagsMatchingPrefix,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core';
import { isLinkIndexExcludedDoc } from './cc1-broadcast.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('tag-index');

const TAG_VALUE_RE = createTagInTextRegex();

export type TagSummaryEntry = {
  name: string;
  count: number;
  isLeaf: boolean;
};

export interface TagIndexState {
  byTag: Map<string, Set<string>>;
  byDoc: Map<string, Set<string>>;
  byDocLiteral: Map<string, Set<string>>;
}

function createEmptyState(): TagIndexState {
  return {
    byTag: new Map(),
    byDoc: new Map(),
    byDocLiteral: new Map(),
  };
}

export interface TagDocMatch {
  documentPath: string;
  matchingTags: string[];
}

function stripInlineCodeSpans(line: string): string {
  return line.replace(/`[^`]*`/g, '');
}

function extractInlineTagsFromBody(body: string): string[] {
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  for (const line of lines) {
    const fenceMatch = /^\s{0,3}([`~]{3,})/.exec(line);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fenceMatch[1];
      } else {
        const closer = new RegExp(
          `^\\s{0,3}${fenceMarker[0] === '`' ? '`' : '~'}{${fenceMarker.length},}\\s*$`,
        );
        if (closer.test(line)) {
          inFence = false;
          fenceMarker = '';
        }
      }
      continue;
    }
    if (inFence) continue;
    const scannable = stripInlineCodeSpans(line);
    TAG_VALUE_RE.lastIndex = 0;
    for (;;) {
      const match = TAG_VALUE_RE.exec(scannable);
      if (match === null) break;
      const value = match[2];
      if (value) out.push(value);
    }
  }
  return out;
}

export function extractAuthoredTags(markdown: string): Set<string> {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const yamlBody = frontmatter ? unwrapFrontmatterFences(frontmatter) : '';
  return new Set<string>([...extractFrontmatterTags(yamlBody), ...extractInlineTagsFromBody(body)]);
}

export class TagCatalog {
  protected state: TagIndexState = createEmptyState();

  updateDocumentFromMarkdown(documentPath: string, markdown: string): void {
    if (isLinkIndexExcludedDoc(documentPath)) return;
    try {
      const authoredTags = extractAuthoredTags(markdown);

      const expanded = new Set<string>();
      for (const tag of authoredTags) {
        for (const prefix of expandTagToHierarchy(tag)) {
          expanded.add(prefix);
        }
      }

      this.applyDocSnapshot(documentPath, authoredTags, expanded);
    } catch (err) {
      log.warn({ documentPath, err }, `Failed to scan ${documentPath} for tag extraction`);
      this.deleteDocument(documentPath);
    }
  }

  deleteDocument(documentPath: string): void {
    if (isLinkIndexExcludedDoc(documentPath)) return;
    const prior = this.state.byDoc.get(documentPath);
    if (!prior) return;
    for (const tag of prior) {
      const docs = this.state.byTag.get(tag);
      if (!docs) continue;
      docs.delete(documentPath);
      if (docs.size === 0) this.state.byTag.delete(tag);
    }
    this.state.byDoc.delete(documentPath);
    this.state.byDocLiteral.delete(documentPath);
  }

  renameDocument(oldDocumentPath: string, newDocumentPath: string, markdown: string): void {
    this.deleteDocument(oldDocumentPath);
    this.updateDocumentFromMarkdown(newDocumentPath, markdown);
  }

  getDocsForTag(tag: string): string[] {
    const docs = this.state.byTag.get(tag);
    if (!docs) return [];
    return [...docs].sort((a, b) => a.localeCompare(b));
  }

  getDocsForTagWithMatches(tag: string): TagDocMatch[] {
    const docs = this.state.byTag.get(tag);
    if (!docs) return [];
    const result: TagDocMatch[] = [];
    for (const documentPath of docs) {
      const literal = this.state.byDocLiteral.get(documentPath);
      if (!literal) continue;
      const matching = tagsMatchingPrefix(literal, tag);
      result.push({
        documentPath,
        matchingTags: [...matching].sort((a, b) => a.localeCompare(b)),
      });
    }
    return result.sort((a, b) => a.documentPath.localeCompare(b.documentPath));
  }

  getDocumentTags(documentPath: string): string[] {
    return [...(this.state.byDocLiteral.get(documentPath) ?? [])].sort();
  }

  getAllTags(): TagSummaryEntry[] {
    const entries = [...this.state.byTag.entries()];
    const allNames = entries.map(([name]) => name);
    const childPrefixSet = new Set<string>();
    for (const name of allNames) {
      const slashIdx = name.indexOf('/');
      if (slashIdx > 0) childPrefixSet.add(name.slice(0, slashIdx));
      let cursor = slashIdx;
      while (cursor > 0) {
        childPrefixSet.add(name.slice(0, cursor));
        cursor = name.indexOf('/', cursor + 1);
      }
    }
    return entries
      .map(([name, docs]) => ({
        name,
        count: docs.size,
        isLeaf: !childPrefixSet.has(name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  protected applyDocSnapshot(
    documentPath: string,
    authoredTags: Set<string>,
    expanded: Set<string>,
  ): void {
    const prior = this.state.byDoc.get(documentPath) ?? new Set<string>();

    for (const tag of prior) {
      if (expanded.has(tag)) continue;
      const docs = this.state.byTag.get(tag);
      if (!docs) continue;
      docs.delete(documentPath);
      if (docs.size === 0) this.state.byTag.delete(tag);
    }

    for (const tag of expanded) {
      let docs = this.state.byTag.get(tag);
      if (!docs) {
        docs = new Set();
        this.state.byTag.set(tag, docs);
      }
      docs.add(documentPath);
    }

    if (expanded.size === 0) {
      this.state.byDoc.delete(documentPath);
      this.state.byDocLiteral.delete(documentPath);
    } else {
      this.state.byDoc.set(documentPath, expanded);
      this.state.byDocLiteral.set(documentPath, authoredTags);
    }
  }
}
