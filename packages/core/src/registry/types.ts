import type { Node as PmNode } from '@tiptap/pm/model';
import type { Nodes as HastNodes } from 'hast';
import type { Nodes as MdastNodes } from 'mdast';
import type { z } from 'zod';
import type { SerializablePropDefSchema } from '../schemas/custom-components.ts';
import type { ComponentRegistry } from './index.ts';

export type SerializablePropDef = z.infer<typeof SerializablePropDefSchema>;
export type PropDefString = Extract<SerializablePropDef, { type: 'string' }>;
export type PropDefBoolean = Extract<SerializablePropDef, { type: 'boolean' }>;
export type PropDefNumber = Extract<SerializablePropDef, { type: 'number' }>;
export type PropDefEnum = Extract<SerializablePropDef, { type: 'enum' }>;
export type PropDefReactNode = Extract<SerializablePropDef, { type: 'reactnode' }>;

export type PropDef = SerializablePropDef & {
  hideWhen?: (values: Record<string, unknown>) => boolean;
};

export interface SerializeContext {
  all: (node: PmNode) => MdastNodes[];
  registry: Pick<ComponentRegistry, 'getOrWildcard'>;
  serializeChildren: (node: PmNode) => string;
}

type TranslateProps = (compatProps: Record<string, unknown>) => Record<string, unknown>;

interface JsxComponentMetaBase {
  name: string;
  authoring?: 'fence' | 'html';
  /** PropPanel/slash-menu hint; NodeViewContent always renders per Precedent #perf-instrumentation-first-class. */
  hasChildren: boolean;
  isSelfClosing?: boolean;
  props: PropDef[];
  icon?: string;
  /** Slash menu grouping category. Precedent #schema-is-add-only keeps this add-only —
   *  extending with new members is free; narrowing is permanent lock-in. */
  category?: 'content' | 'media' | 'embed';
  displayName?: string;
  description?: string;
  searchTerms?: string[];
  legacyNames?: readonly string[];
  emptyChildName?: string;
  placeholder?: { label?: string; icon?: string };
  exampleBody?: string;
  example?: string;
  serialize: (node: PmNode, ctx: SerializeContext) => MdastNodes;
  toClipboardHast?: (
    node: PmNode,
    ctx: ClipboardHastContext,
    liveDom?: Element,
  ) => HastNodes | null;
}

export interface ClipboardHastContext {
  registry: Pick<ComponentRegistry, 'getOrWildcard'>;
  descriptorName: string;
}

interface CanonicalMeta extends JsxComponentMetaBase {
  surface: 'canonical';
}

export interface CompatMeta extends JsxComponentMetaBase {
  surface: 'compat';
  rendersAs: string;
  translateProps: TranslateProps;
}

export type JsxComponentMeta = CanonicalMeta | CompatMeta;
