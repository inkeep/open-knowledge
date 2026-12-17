import type { CustomComponentManifestEntry, PropHideRule } from '../custom-components.ts';
import { emitMdxJsx } from '../markdown/serialize-helpers.ts';
import { isLoomUrl } from '../utils/loom-embed.ts';
import { isVimeoUrl } from '../utils/vimeo-embed.ts';
import { parseYouTubeUrl } from '../utils/youtube-embed.ts';
import {
  type CompatEntry,
  MARKDOWN_AUTHORED_COMPONENTS,
  markdownCompatComponents,
} from './built-ins.ts';
import {
  DEFAULT_COMPONENT_HIDE_RULES,
  DEFAULT_COMPONENTS,
} from './default-components.generated.ts';
import type { CompatMeta, JsxComponentMeta, PropDef } from './types.ts';

type PropVisibility = NonNullable<PropDef['hideWhen']>;

const PROP_VALUE_MATCHES: Readonly<
  Record<PropHideRule['matches'][number], (value: unknown) => boolean>
> = {
  'not-true': (value) => value !== true,
  'youtube-url': (value) => typeof value === 'string' && parseYouTubeUrl(value) !== null,
  'vimeo-url': (value) => typeof value === 'string' && isVimeoUrl(value),
  'loom-url': (value) => typeof value === 'string' && isLoomUrl(value),
};

function hideWhen({ prop, matches }: PropHideRule): PropVisibility {
  return (values) => matches.some((matcher) => PROP_VALUE_MATCHES[matcher](values[prop]));
}

function canonicalComponent(entry: CustomComponentManifestEntry): JsxComponentMeta {
  const rules = DEFAULT_COMPONENT_HIDE_RULES[entry.name] ?? {};
  const props: PropDef[] = entry.props.map((prop) => {
    const rule = rules[prop.name];
    return rule ? { ...prop, hideWhen: hideWhen(rule) } : prop;
  });
  return {
    ...entry,
    surface: 'canonical',
    ...(entry.hasChildren ? {} : { isSelfClosing: true }),
    props,
    ...(MARKDOWN_AUTHORED_COMPONENTS[entry.name] ?? {
      serialize: (node, ctx) => emitMdxJsx(entry.name, node, ctx, props),
    }),
  };
}

const canonicalComponents = DEFAULT_COMPONENTS.map(canonicalComponent);

function canonicalProps(component: string, names: readonly string[]): PropDef[] {
  const props = canonicalComponents.find((meta) => meta.name === component)?.props ?? [];
  return names.map((name) => {
    const prop = props.find((candidate) => candidate.name === name);
    if (!prop) throw new Error(`Default component ${component} has no ${name} prop`);
    return prop;
  });
}

function withCanonicalName(entry: CompatEntry): CompatMeta {
  const canonical = canonicalComponents.find((candidate) => candidate.name === entry.rendersAs);
  if (!canonical)
    throw new Error(
      `${entry.name} renders as ${entry.rendersAs}, which is not a default component`,
    );
  return { ...entry, displayName: canonical.displayName };
}

export const builtInComponents: JsxComponentMeta[] = [
  ...canonicalComponents,
  ...markdownCompatComponents(canonicalProps).map(withCanonicalName),
];
