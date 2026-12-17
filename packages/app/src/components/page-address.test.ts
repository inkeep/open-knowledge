import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { deriveKnownFolderPaths } from './navigation-targets';
import {
  linkAddress,
  type PageAddressListing,
  type PageAddressLookup,
  resolvePageAddress,
} from './page-address';

function lookupOf(paths: readonly string[]): PageAddressLookup {
  const pages = createTargetNamespace('document', paths);
  return {
    pages,
    folderPaths: deriveKnownFolderPaths(pages),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  };
}

function listingOf(documents: readonly string[]): PageAddressListing {
  const paths = new Set(documents.map(storedDocumentPath));
  return { index: documentIndexOf(paths, true), ...lookupOf(documents) };
}

const at = (path: string) => ({ kind: 'doc', path: storedDocumentPath(path) }) as const;
const folderAt = (folderPath: string) => ({ kind: 'folder', folderPath }) as const;
const openDoc = (documentPath: string) => ({
  kind: 'open',
  target: { kind: 'doc', target: documentPath, documentPath },
});

const lookup = lookupOf([
  'Roadmap.md',
  'notes/Launch Plan.md',
  'notes/Café résumé.md',
  'guides/index.md',
]);
const cloud = listingOf([
  'guides/setup.md',
  'notes/draft.mdx',
  'beta.md.md',
  'tool.py',
  'README',
  'notes/Café résumé.md',
]);
const editor = { canCreate: true, listingAuthoritative: true };
const viewer = { canCreate: false, listingAuthoritative: true };
const callers = [editor, viewer];

describe('resolvePageAddress', () => {
  test.each(['guides/setup.md', 'notes/draft.mdx', 'beta.md.md', 'tool.py', 'README'])(
    'the address %s opens that document for editors and viewers',
    (path) => {
      for (const caller of callers)
        expect(resolvePageAddress(at(path), cloud, caller)).toEqual(openDoc(path));
    },
  );

  test.each([
    ['a page named without its extension', 'guides/setup'],
    ['a page named with the other page extension', 'guides/setup.mdx'],
    ['an .mdx page named as .md', 'notes/draft.md'],
    ['an upper-case extension', 'guides/setup.MD'],
    ['wrong case', 'Guides/setup.md'],
    ['a decomposed accent', 'notes/Café résumé.md'.normalize('NFD')],
    ['a text document named as a page', 'README.md'],
    ['a text document with a page extension added', 'tool.py.mdx'],
    ['a page named without its folder', 'setup.md'],
    ['a slug spelling', 'notes/cafe-resume.md'],
  ])('an address with %s is not found, even for someone who may create pages', (_, path) => {
    for (const caller of callers)
      expect(resolvePageAddress(at(path), cloud, caller)).toEqual({ kind: 'not-found' });
  });

  test('a same-stem pair on this computer opens each file at its own address', () => {
    const local = listingOf(['foo.md', 'foo.mdx']);
    expect(resolvePageAddress(at('foo.md'), local, viewer)).toEqual(openDoc('foo.md'));
    expect(resolvePageAddress(at('foo.mdx'), local, viewer)).toEqual(openDoc('foo.mdx'));
    expect(resolvePageAddress(at('foo'), local, editor)).toEqual({ kind: 'not-found' });
  });

  test('a page opens at its own path and not at its extensionless name', () => {
    const onlyPage = listingOf(['README.md']);
    expect(resolvePageAddress(at('README.md'), onlyPage, viewer)).toEqual(openDoc('README.md'));
    expect(resolvePageAddress(at('README'), onlyPage, editor)).toEqual({ kind: 'not-found' });
  });

  test('a .md address no document has creates that page only for someone who may create pages', () => {
    expect(resolvePageAddress(at('Brand New.md'), cloud, editor)).toEqual({
      kind: 'create',
      path: 'Brand New.md',
    });
    expect(resolvePageAddress(at('Brand New.md'), cloud, viewer)).toEqual({ kind: 'not-found' });
  });

  test('the address beta.md creates the page beta.md beside the page beta.md.md', () => {
    expect(resolvePageAddress(at('beta.md'), cloud, editor)).toEqual({
      kind: 'create',
      path: 'beta.md',
    });
  });

  test.each([
    ['a name with no extension', 'Brand New'],
    ['an .mdx address', 'Brand New.mdx'],
    ['a text document address', 'notes/flow.mmd'],
    ['a bare extension', '.md'],
    ['a folder-shaped name', 'notes/.md'],
  ])('%s that no document has is not found for someone who may create pages', (_, path) => {
    expect(resolvePageAddress(at(path), cloud, editor)).toEqual({ kind: 'not-found' });
  });

  test('an address whose page name another file already has is not found, not a second page', () => {
    expect(resolvePageAddress(at('notes/draft.md'), cloud, editor)).toEqual({ kind: 'not-found' });
  });

  test('a folder address opens the folder only when spelled exactly, with or without the slash', () => {
    const folder = {
      kind: 'open',
      target: { kind: 'folder', target: 'notes', folderPath: 'notes' },
    };
    expect(resolvePageAddress(folderAt('notes'), cloud, viewer)).toEqual(folder);
    expect(resolvePageAddress(at('notes'), cloud, viewer)).toEqual(folder);
    expect(resolvePageAddress(folderAt('Notes'), cloud, editor)).toEqual({ kind: 'not-found' });
    expect(resolvePageAddress(at('Notes'), cloud, viewer)).toEqual({ kind: 'not-found' });
    expect(resolvePageAddress(folderAt('missing-folder'), cloud, editor)).toEqual({
      kind: 'not-found',
    });
  });

  test('a page address the listing does not answer opens its page without waiting for an authoritative listing', () => {
    const provisional = { canCreate: true, listingAuthoritative: false };
    expect(resolvePageAddress(at('Unlisted Page.md'), listingOf([]), provisional)).toEqual(
      openDoc('Unlisted Page.md'),
    );
    expect(resolvePageAddress(at('guides/Intro.MDX'), cloud, provisional)).toEqual(
      openDoc('guides/Intro.MDX'),
    );
  });

  test('a page address the listing does not answer waits for an authoritative listing for someone who may not create pages', () => {
    const provisionalViewer = { canCreate: false, listingAuthoritative: false };
    expect(resolvePageAddress(at('Unlisted Page.md'), listingOf([]), provisionalViewer)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(at('guides/Intro.mdx'), cloud, provisionalViewer)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(at('guides/setup.md'), cloud, provisionalViewer)).toEqual(
      openDoc('guides/setup.md'),
    );
  });

  test('a non-page address the listing does not answer waits for an authoritative listing instead of being refused or created', () => {
    const provisional = { canCreate: true, listingAuthoritative: false };
    expect(resolvePageAddress(at('guides/setup'), cloud, provisional)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(at('notes/data.csv'), cloud, provisional)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(at('.md'), listingOf([]), provisional)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(folderAt('later'), cloud, provisional)).toEqual({
      kind: 'awaiting-listing',
    });
    expect(resolvePageAddress(at('guides/setup.md'), cloud, provisional)).toEqual(
      openDoc('guides/setup.md'),
    );
  });

  test('a page address whose page the listing has under another extension waits for an authoritative listing', () => {
    const provisional = { canCreate: true, listingAuthoritative: false };
    expect(resolvePageAddress(at('notes/draft.md'), cloud, provisional)).toEqual({
      kind: 'awaiting-listing',
    });
  });

  test('a person opening one shared file reaches that file and nothing else', () => {
    const guest = listingOf(['plans/Q4 roadmap.md']);
    const soleFile = { ...guest, folderPaths: new Set<string>() };
    expect(resolvePageAddress(at('plans/Q4 roadmap.md'), soleFile, viewer)).toEqual(
      openDoc('plans/Q4 roadmap.md'),
    );
    expect(resolvePageAddress(at('plans/Q4 roadmap'), soleFile, viewer)).toEqual({
      kind: 'not-found',
    });
    expect(resolvePageAddress(at('plans/other.md'), soleFile, viewer)).toEqual({
      kind: 'not-found',
    });
  });
});

describe('linkAddress', () => {
  test.each([
    ['roadmap', { kind: 'doc', documentPath: 'Roadmap.md' }],
    ['Roadmap.md', { kind: 'doc', documentPath: 'Roadmap.md' }],
    ['Launch Plan', { kind: 'doc', documentPath: 'notes/Launch Plan.md' }],
    ['launch-plan', { kind: 'doc', documentPath: 'notes/Launch Plan.md' }],
    ['Guides', { kind: 'doc', documentPath: 'guides/index.md' }],
    ['guides', { kind: 'folder', folderPath: 'guides' }],
  ] as const)('a link written as %s resolves to %j', (spelling, address) => {
    expect(linkAddress(spelling, lookup)).toEqual(address);
  });

  test('a link to a page that does not exist keeps its spelling', () => {
    expect(linkAddress('Brand New', lookup)).toEqual({ kind: 'doc', documentPath: 'Brand New' });
  });

  test('a managed page keeps its own name', () => {
    expect(linkAddress('__skill__/global/demo', lookup)).toEqual({
      kind: 'doc',
      documentPath: '__skill__/global/demo',
    });
  });
});
