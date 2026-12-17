import { sharedExtensions } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { getSchema } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import {
  type ContextMenuTarget,
  classifyContextMenuTarget,
  resolveContextMenuRoute,
} from './asset-context-menu';

const schema = getSchema(sharedExtensions);

function legacyEmbed(target: string, resolvedSrc: string | null = null) {
  return schema.nodeFromJSON({ type: 'wikiLinkEmbed', attrs: { target, resolvedSrc } });
}

function image(src: string) {
  return schema.nodeFromJSON({ type: 'image', attrs: { src } });
}

function jsxBlock(componentName: string, props: Record<string, unknown>) {
  return schema.nodeFromJSON({ type: 'jsxComponent', attrs: { componentName, props } });
}

function jsxInline(componentName: string, props: Record<string, unknown>) {
  return schema.nodeFromJSON({ type: 'jsxInline', attrs: { componentName, props } });
}

function wikiLink(target: string) {
  return schema.nodeFromJSON({ type: 'wikiLink', attrs: { target } });
}

function listPages(...documentPaths: string[]): void {
  setPageListCache({
    pages: createTargetNamespace('document', documentPaths),
    folderPaths: new Set(['guides']),
    pagesBySlug: buildPagesBySlugIndex(documentPaths, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(documentPaths, toWikiLinkSlug),
  });
}

afterEach(() => {
  __resetPageListCacheForTests();
  switchBrainScope({ brainPath: null });
});

describe('classifyContextMenuTarget on legacy wiki embeds', () => {
  test('a file embed is an asset beside the document', () => {
    expect(classifyContextMenuTarget(legacyEmbed('meeting.pdf'), 'notes/readme')).toEqual({
      kind: 'asset',
      relPath: 'notes/meeting.pdf',
      title: 'meeting.pdf',
    });
  });

  test('an embed target resolves literally while a markdown image decodes to its neighbour', () => {
    expect(
      classifyContextMenuTarget(legacyEmbed('100%20done.pdf'), 'notes/readme')?.relPath,
    ).not.toBe('notes/100 done.pdf');
    expect(classifyContextMenuTarget(image('./100%20done.png'), 'notes/readme')?.relPath).toBe(
      'notes/100 done.png',
    );
  });

  test('a resolved embed uses its stored brain path', () => {
    expect(
      classifyContextMenuTarget(legacyEmbed('diagram.png', '/assets/diagram.png'), 'notes/readme'),
    ).toEqual({ kind: 'image', relPath: 'assets/diagram.png', title: 'diagram.png' });
  });

  test('an embed whose path escapes the brain root is not an asset', () => {
    expect(
      classifyContextMenuTarget(legacyEmbed('../../etc/passwd.pdf'), 'notes/readme'),
    ).toBeNull();
  });

  test('an embed with an empty target is not an asset', () => {
    expect(classifyContextMenuTarget(legacyEmbed(''), 'notes/readme')).toBeNull();
  });

  test('an embed of a markdown document is not an asset', () => {
    expect(classifyContextMenuTarget(legacyEmbed('guide.md'), 'notes/readme')).toBeNull();
  });
});

describe('classifyContextMenuTarget on images', () => {
  test('a markdown image is an image resolved against the document', () => {
    expect(classifyContextMenuTarget(image('./photo.png'), 'notes/readme')).toEqual({
      kind: 'image',
      relPath: 'notes/photo.png',
      title: 'photo.png',
    });
  });

  test.each([
    { src: './c%23-snippets.png', title: 'c#-snippets.png' },
    { src: './what%3F.png', title: 'what?.png' },
  ])('a markdown image keeps the encoded filename $src', ({ src, title }) => {
    expect(classifyContextMenuTarget(image(src), 'notes/index')).toEqual({
      kind: 'image',
      relPath: `notes/${title}`,
      title,
    });
  });

  test.each([
    { src: './c%23-snippets.png', title: 'c#-snippets.png' },
    { src: './what%3F.png', title: 'what?.png' },
  ])('a CommonMarkImage keeps the encoded filename $src', ({ src, title }) => {
    expect(classifyContextMenuTarget(jsxBlock('CommonMarkImage', { src }), 'notes/index')).toEqual({
      kind: 'image',
      relPath: `notes/${title}`,
      title,
    });
  });

  test('an external image is not an asset', () => {
    expect(
      classifyContextMenuTarget(image('https://example.com/photo.png'), 'notes/readme'),
    ).toBeNull();
  });

  test.each(['./team photo.png', '/notes/team photo.png'])(
    'a CommonMarkImage with src %s is the same brain image',
    (src) => {
      expect(
        classifyContextMenuTarget(jsxBlock('CommonMarkImage', { src }), 'notes/readme'),
      ).toEqual({ kind: 'image', relPath: 'notes/team photo.png', title: 'team photo.png' });
    },
  );

  test('a wiki-embedded image uses its stored brain path, not its target', () => {
    expect(
      classifyContextMenuTarget(
        jsxBlock('WikiEmbedImage', { src: '/assets/diagram.png', target: 'diagram.png' }),
        'notes/readme',
      ),
    ).toEqual({ kind: 'image', relPath: 'assets/diagram.png', title: 'diagram.png' });
  });

  test('an unresolved wiki-embedded image keeps the percent sequences of its target literal', () => {
    expect(
      classifyContextMenuTarget(
        jsxBlock('WikiEmbedImage', { src: '100%20done.png', target: '100%20done.png' }),
        'notes/readme',
      ),
    ).toEqual({ kind: 'image', relPath: 'notes/100%20done.png', title: '100%20done.png' });
  });

  test('an inline JSX img is an image', () => {
    expect(
      classifyContextMenuTarget(jsxInline('img', { src: './inline chart.png' }), 'notes/readme'),
    ).toEqual({ kind: 'image', relPath: 'notes/inline chart.png', title: 'inline chart.png' });
  });
});

function imageReference(identifier: string) {
  return schema.nodeFromJSON({
    type: 'imageReference',
    attrs: { identifier, label: identifier, alt: 'Chart' },
  });
}

function documentWithDefinition(label: string, href: string) {
  return schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [imageReference(label).toJSON()] },
      { type: 'linkRefDef', attrs: { label, href } },
    ],
  });
}

describe('classifyContextMenuTarget on image references', () => {
  test('an image reference is the image its definition points at', () => {
    expect(
      classifyContextMenuTarget(
        imageReference('Chart'),
        'notes/readme',
        documentWithDefinition('chart', './charts/ref%20chart.png'),
      ),
    ).toEqual({ kind: 'image', relPath: 'notes/charts/ref chart.png', title: 'ref chart.png' });
  });

  test('an image reference without a matching definition is not a target', () => {
    expect(
      classifyContextMenuTarget(
        imageReference('missing'),
        'notes/readme',
        documentWithDefinition('chart', './chart.png'),
      ),
    ).toBeNull();
  });

  test('an image reference whose definition is external is not a target', () => {
    expect(
      classifyContextMenuTarget(
        imageReference('chart'),
        'notes/readme',
        documentWithDefinition('chart', 'https://example.com/chart.png'),
      ),
    ).toBeNull();
  });
});

describe('classifyContextMenuTarget on files and links', () => {
  test('a File component is an asset', () => {
    expect(
      classifyContextMenuTarget(jsxBlock('File', { src: './file.pdf' }), 'notes/readme'),
    ).toEqual({ kind: 'asset', relPath: 'notes/file.pdf', title: 'file.pdf' });
  });

  test('an unresolved wiki-embedded file keeps the percent sequences of its target literal', () => {
    expect(
      classifyContextMenuTarget(
        jsxBlock('WikiEmbedFile', { src: '100%20done.pdf', target: '100%20done.pdf' }),
        'notes/readme',
      ),
    ).toEqual({ kind: 'asset', relPath: 'notes/100%20done.pdf', title: '100%20done.pdf' });
  });

  test('a File component pointing at a markdown document is not an asset', () => {
    expect(
      classifyContextMenuTarget(jsxBlock('File', { src: './guide.md' }), 'docs/readme'),
    ).toBeNull();
  });

  test('a wiki link targets the path of the linked markdown document', () => {
    listPages('guides/install.mdx');
    expect(classifyContextMenuTarget(wikiLink('guides/install'), 'docs/readme.md')).toEqual({
      kind: 'wiki-link',
      relPath: 'guides/install.mdx',
      title: 'guides/install',
      documentPath: 'guides/install.mdx',
    });
  });

  test.each([
    ['its basename', 'install'],
    ['its markdown file name', 'guides/install.md'],
    ['a slug of its name', 'Guides/Install'],
  ])('a wiki link naming the document by %s carries the document its click opens', (_, target) => {
    listPages('guides/install.md');
    expect(classifyContextMenuTarget(wikiLink(target), 'docs/readme.md')).toMatchObject({
      kind: 'wiki-link',
      title: target,
      documentPath: 'guides/install.md',
    });
  });

  test('a wiki link to a folder with an index page carries the index page its click opens', () => {
    listPages('guides/index.md', 'guides/install.md');
    expect(classifyContextMenuTarget(wikiLink('guides'), 'docs/readme.md')).toEqual({
      kind: 'wiki-link',
      relPath: 'guides/index.md',
      title: 'guides',
      documentPath: 'guides/index.md',
    });
  });

  test('a wiki link to no document carries no document, before or after the page list loads', () => {
    expect(classifyContextMenuTarget(wikiLink('guides/install'), 'docs/readme.md')).toMatchObject({
      documentPath: null,
    });
    listPages('guides/install.md');
    expect(classifyContextMenuTarget(wikiLink('missing page'), 'docs/readme.md')).toEqual({
      kind: 'wiki-link',
      relPath: 'missing page',
      title: 'missing page',
      documentPath: null,
    });
  });

  test('an unrelated JSX component is not a target', () => {
    expect(
      classifyContextMenuTarget(jsxBlock('Callout', { src: './photo.png' }), 'notes/readme'),
    ).toBeNull();
  });

  test('a paragraph is not a target', () => {
    expect(
      classifyContextMenuTarget(schema.nodeFromJSON({ type: 'paragraph' }), 'notes/readme'),
    ).toBeNull();
  });
});

function cloudParsedEmbeds(documentPath: string) {
  const parsed = new MarkdownManager({ extensions: sharedExtensions }).parse(
    '![[pic.png]]\n\n![[spec.pdf]]\n',
    { sourcePath: documentPath },
  );
  const doc = schema.nodeFromJSON(parsed);
  return { image: doc.child(0), file: doc.child(1) };
}

function listAssets(...assetPaths: string[]): void {
  setPageListCache({
    pages: new Set(['notes/readme']),
    folderPaths: new Set(['notes', 'assets']),
    assetPaths: new Set(assetPaths),
    pagesBySlug: buildPagesBySlugIndex(['notes/readme'], toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(['notes/readme'], toWikiLinkSlug),
  });
}

describe('classifyContextMenuTarget on bare wiki embeds a cloud brain stores unresolved', () => {
  test('the parsed embeds keep the bare target as their src and carry no size', () => {
    const { image: pic, file } = cloudParsedEmbeds('notes/readme');
    expect(pic.attrs).toMatchObject({
      componentName: 'WikiEmbedImage',
      props: { src: 'pic.png', target: 'pic.png' },
    });
    expect(file.attrs).toMatchObject({
      componentName: 'WikiEmbedFile',
      props: { src: 'spec.pdf', target: 'spec.pdf' },
    });
    expect(file.attrs.props.size ?? null).toBeNull();
  });

  test('an embedded image targets the listed asset it shows, not a file beside the page', () => {
    listAssets('assets/pic.png', 'assets/spec.pdf');
    const { image: pic } = cloudParsedEmbeds('notes/readme');
    expect(classifyContextMenuTarget(pic, 'notes/readme')).toEqual({
      kind: 'image',
      relPath: 'assets/pic.png',
      title: 'pic.png',
    });
  });

  test('an embedded file targets the listed asset it shows, not a file beside the page', () => {
    listAssets('assets/pic.png', 'assets/spec.pdf');
    const { file } = cloudParsedEmbeds('notes/readme');
    expect(classifyContextMenuTarget(file, 'notes/readme')).toEqual({
      kind: 'asset',
      relPath: 'assets/spec.pdf',
      title: 'spec.pdf',
    });
  });

  test('embeds parsed before their assets are listed target the assets once the listing has them', () => {
    listAssets();
    const { image: pic, file } = cloudParsedEmbeds('notes/readme');
    listAssets('assets/pic.png', 'assets/spec.pdf');
    expect(classifyContextMenuTarget(pic, 'notes/readme')?.relPath).toBe('assets/pic.png');
    expect(classifyContextMenuTarget(file, 'notes/readme')?.relPath).toBe('assets/spec.pdf');
  });
});

const BRIDGE = {} as NonNullable<Window['okDesktop']>;

function showLocalBrain(): void {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name: 'Field notes',
    folder: '/Users/a/notes',
  });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer('https://app.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'wsp_atlas',
      brainId:
        parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
}

const ASSET: ContextMenuTarget = { kind: 'asset', relPath: 'notes/file.pdf', title: 'file.pdf' };
const IMAGE: ContextMenuTarget = { kind: 'image', relPath: 'notes/photo.png', title: 'photo.png' };
const WIKI_LINK: ContextMenuTarget = {
  kind: 'wiki-link',
  relPath: 'guides/install.md',
  title: 'guides/install',
  documentPath: 'guides/install',
};

describe('resolveContextMenuRoute', () => {
  test.each([ASSET, IMAGE, WIKI_LINK])(
    'a desktop window with a local filesystem sends a $kind to the native menu',
    (target) => {
      showLocalBrain();
      expect(resolveContextMenuRoute(target, BRIDGE, false)).toEqual({
        kind: 'native',
        bridge: BRIDGE,
      });
    },
  );

  test.each([
    { host: 'a desktop window without a local filesystem', bridge: BRIDGE },
    { host: 'a browser', bridge: undefined },
  ])(
    '$host shows the in-app menu for assets and keeps the native menu for wiki links',
    ({ bridge }) => {
      showCloudBrain();
      expect(resolveContextMenuRoute(ASSET, bridge, false)).toEqual({ kind: 'in-app' });
      expect(resolveContextMenuRoute(IMAGE, bridge, false)).toEqual({ kind: 'in-app' });
      expect(resolveContextMenuRoute(WIKI_LINK, bridge, false)).toEqual({ kind: 'none' });
    },
  );

  test('a cloud desktop window whose folder sync runs shows the in-app menu for wiki links too', () => {
    showCloudBrain();
    expect(resolveContextMenuRoute(WIKI_LINK, BRIDGE, true)).toEqual({ kind: 'in-app' });
    expect(resolveContextMenuRoute(ASSET, BRIDGE, true)).toEqual({ kind: 'in-app' });
  });

  test('a cloud desktop window whose folder sync runs keeps the native menu for a wiki link to no document', () => {
    const unresolved: ContextMenuTarget = { ...WIKI_LINK, documentPath: null };
    showCloudBrain();
    expect(resolveContextMenuRoute(unresolved, BRIDGE, true)).toEqual({ kind: 'none' });
    showLocalBrain();
    expect(resolveContextMenuRoute(unresolved, BRIDGE, false)).toEqual({
      kind: 'native',
      bridge: BRIDGE,
    });
  });
});
