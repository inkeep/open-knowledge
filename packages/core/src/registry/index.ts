export { propToMdxJsxAttribute } from '../markdown/serialize-helpers.ts';
export { DEFAULT_COMPONENTS } from './default-components.generated.ts';
export { builtInComponents } from './default-components.ts';
export { type JsxAttributeValueSource, jsxAttributeValue } from './jsx-attribute-value.ts';
export { propDescription, resolveLegacyProps } from './legacy-props.ts';

import { emitMdxJsx } from '../markdown/serialize-helpers.ts';
import { builtInComponents } from './default-components.ts';
import type { JsxComponentMeta } from './types.ts';

export const UNREGISTERED_COMPONENT_REASON_PREFIX = 'Unregistered component:';

export function unregisteredComponentReason(componentName: string): string {
  return `${UNREGISTERED_COMPONENT_REASON_PREFIX} ${componentName}`;
}

export const wildcardMeta: JsxComponentMeta = {
  name: '*',
  surface: 'canonical',
  hasChildren: true,
  props: [],
  description: 'Unregistered component — children editable as markdown',
  serialize: (node, ctx) => {
    const componentName = (node.attrs.componentName as string) || '*';
    return emitMdxJsx(componentName, node, ctx);
  },
};

export function firstParagraph(summary: string): string {
  return summary.split('\n\n', 1)[0] ?? '';
}

export interface ComponentRegistry {
  get(name: string): JsxComponentMeta | undefined;
  getOrWildcard(name: string): JsxComponentMeta;
  set(name: string, meta: JsxComponentMeta): void;
  has(name: string): boolean;
  entries(): IterableIterator<[string, JsxComponentMeta]>;
}

export function createRegistry(): ComponentRegistry {
  const map = new Map<string, JsxComponentMeta>();
  const legacy = new Map<string, JsxComponentMeta>();

  map.set('*', wildcardMeta);

  for (const meta of builtInComponents) {
    map.set(meta.name, meta);
    for (const legacyName of meta.legacyNames ?? []) legacy.set(legacyName, meta);
  }

  const get = (name: string) => map.get(name) ?? legacy.get(name);

  return {
    get,
    getOrWildcard(name) {
      return get(name) ?? (map.get('*') as JsxComponentMeta);
    },
    set(name, meta) {
      map.set(name, meta);
    },
    has(name) {
      return get(name) !== undefined;
    },
    entries() {
      return map.entries();
    },
  };
}
