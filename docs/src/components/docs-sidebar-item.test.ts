// @vitest-environment jsdom

import { FrameworkProvider } from 'fumadocs-core/framework';
import type * as PageTree from 'fumadocs-core/page-tree';
import { flattenTree } from 'fumadocs-core/page-tree';
import {
  Sidebar,
  type SidebarComponents,
  SidebarPageTree,
} from 'fumadocs-ui/components/layout/sidebar';
import { TreeContextProvider } from 'fumadocs-ui/contexts/tree';
import { CodeXml } from 'lucide-react';
import { act, createElement, type FC, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DocsPageTreeItem } from '../lib/sidebar-title.ts';
import { DocsSidebarItem } from './docs-sidebar-item.tsx';
import { DocsSidebarSeparator } from './docs-sidebar-separator.tsx';

vi.doMock('../../.source/server', () => ({
  docs: {
    toFumadocsSource: () => ({
      files: [
        {
          type: 'page',
          path: 'workflows/entity-vault.mdx',
          slugs: ['workflows', 'entity-vault'],
          data: {
            title: 'Entity vault (GBrain-compatible) workflow',
            sidebarTitle: 'Entity vault (GBrain)',
            icon: 'LuBoxes',
          },
        },
        {
          type: 'page',
          path: 'workflows/plain-notes.mdx',
          slugs: ['workflows', 'plain-notes'],
          data: {
            title: 'Plain notes',
          },
        },
      ],
    }),
  },
}));

vi.doMock('../lib/github-stars', () => ({
  getDocsBuildGitHubStars: async () => ({ stars: 0 }),
}));

const { source } = await import('../lib/source.ts');
const { default: Layout } = await import('../app/docs/layout.tsx');

const layout = (await Layout({ children: null } as never)) as ReactElement<{
  sidebar?: { components?: Partial<SidebarComponents> };
}>;
const sidebarComponents = layout.props.sidebar?.components;
const LayoutItem = sidebarComponents?.Item;
const LayoutSeparator = sidebarComponents?.Separator;

const items = flattenTree(source.pageTree.children);
const overrideItem = items.find((item) => item.url === '/docs/workflows/entity-vault');
const fallbackItem = items.find((item) => item.url === '/docs/workflows/plain-notes');

const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe('docs sidebar item', () => {
  let container: HTMLDivElement;
  let root: Root;
  let priorMatchMedia: PropertyDescriptor | undefined;

  beforeEach(() => {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
    priorMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (priorMatchMedia) {
      Object.defineProperty(window, 'matchMedia', priorMatchMedia);
    } else {
      Reflect.deleteProperty(window, 'matchMedia');
    }
  });

  const render = (children: ReactNode, pathname: string) =>
    act(() => {
      root.render(
        createElement(
          FrameworkProvider,
          {
            usePathname: () => pathname,
            useParams: () => ({}),
            useRouter: () => ({ push() {}, refresh() {} }),
          },
          children,
        ),
      );
    });

  const renderTree = (pathname: string) =>
    render(
      createElement(
        TreeContextProvider,
        { tree: source.pageTree },
        createElement(Sidebar, {
          Content: createElement(SidebarPageTree, { components: sidebarComponents }),
        }),
      ),
      pathname,
    );

  const renderItem = (item: PageTree.Item, pathname = item.url) =>
    render(
      createElement(Sidebar, {
        Content: createElement(LayoutItem as FC<{ item: PageTree.Item }>, { item }),
      }),
      pathname,
    );

  const anchorByHref = (href: string) => {
    const anchor = [...container.querySelectorAll('a')].find(
      (a) => a.getAttribute('href') === href,
    );
    if (!anchor) throw new Error(`No sidebar row rendered for ${href}`);
    return anchor;
  };

  test('the docs layout registers its custom sidebar slots', () => {
    expect(LayoutItem).toBe(DocsSidebarItem);
    expect(LayoutSeparator).toBe(DocsSidebarSeparator);
  });

  test('a page with sidebarTitle renders the short label without renaming the tree node', () => {
    expect(overrideItem?.name).toBe('Entity vault (GBrain-compatible) workflow');
    renderTree('/docs/workflows/entity-vault');
    const anchor = anchorByHref('/docs/workflows/entity-vault');
    expect(anchor.textContent).toBe('Entity vault (GBrain)');
  });

  test('an active page forwards its configured icon', () => {
    const item = overrideItem as PageTree.Item;
    renderItem({ ...item, icon: undefined });
    expect(anchorByHref(item.url).querySelector('svg')).toBeNull();
    renderItem(item);
    expect(anchorByHref(item.url).querySelector('svg')).not.toBeNull();
  });

  test('a page without sidebarTitle renders its title', () => {
    renderTree('/docs/workflows/entity-vault');
    const anchor = anchorByHref('/docs/workflows/plain-notes');
    expect(anchor.textContent).toBe('Plain notes');
    expect(anchor.querySelector('svg')).toBeNull();
  });

  test('an empty sidebarTitle falls back to the title at render', () => {
    const blank: DocsPageTreeItem = { ...(fallbackItem as PageTree.Item), sidebarTitle: '' };
    renderItem(blank);
    expect(anchorByHref('/docs/workflows/plain-notes').textContent).toBe('Plain notes');
  });

  test('a whitespace-only sidebarTitle falls back to the title at render', () => {
    const blank: DocsPageTreeItem = { ...(fallbackItem as PageTree.Item), sidebarTitle: '   ' };
    renderItem(blank);
    expect(anchorByHref('/docs/workflows/plain-notes').textContent).toBe('Plain notes');
  });

  test('an external item keeps its href and the default external-link icon', () => {
    const base = {
      ...(fallbackItem as PageTree.Item),
      icon: undefined,
      name: 'External guide',
      url: 'https://example.com/guide',
    };
    renderItem({ ...base, external: false });
    expect(anchorByHref(base.url).querySelector('svg')).toBeNull();
    renderItem({ ...base, external: true });
    const external = anchorByHref(base.url);
    expect(external.querySelectorAll('svg')).toHaveLength(1);
    expect(external.textContent).toBe('External guide (opens in a new tab)');

    renderItem({
      ...base,
      external: true,
      name: 'Hosted API',
      icon: createElement(CodeXml, { 'aria-label': 'API' }),
    });
    const api = anchorByHref(base.url);
    expect(api.querySelector('svg[aria-label="API"]')).not.toBeNull();
    expect(api.querySelectorAll('svg')).toHaveLength(2);
    expect(api.textContent).toBe('Hosted API (opens in a new tab)');
    expect(api.target).toBe('_blank');
  });
});
