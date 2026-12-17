/**
 * The three sibling write-side primitives for the Y.Text-is-truth contract (precedent #ytext-is-truth):
 * `composeAndWriteRawBody`, `replaceRawBody` and `deriveFragmentFromYtext`, each owning one
 * paired-write semantics. No primitive calls `doc.transact()`; the caller wraps.
 */
import { applyFastDiff } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { parsedBodyOf } from '@inkeep/openknowledge-core/bridge/doc-boundary-space';
import { parseWithFallback } from '@inkeep/openknowledge-core/markdown';
import type { JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { deriveAppendedTail, rememberDerivedSource } from './bridge-appended-tail.ts';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';
import type { DeriveLossDetectOptions } from './bridge-loss-detector.ts';
import { mdManager, schema } from './md-manager.ts';
import { getLogger } from './runtime-logger.ts';
import { type AgentWriteContext, isStagingRequest } from './storage/providers.ts';
import { setActiveSpanAttributes, withSpanSync } from './telemetry-api.ts';

const log = getLogger('bridge-derive-loss');

interface EmbedResolverContext {
  resolveEmbed: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  sourcePath: string;
}

type EmbedResolverArg = EmbedResolverContext | false | undefined;

export interface PrecomputedParse {
  rawContent: string;
  parsedJson: JSONContent;
}

function parseBodyWithPrecompute(
  document: Y.Doc,
  rawContent: string,
  embedResolver: EmbedResolverArg,
  precomputed: PrecomputedParse | undefined,
): { parsedJson: JSONContent; strict: boolean | undefined } {
  if (precomputed !== undefined && precomputed.rawContent === rawContent) {
    return { parsedJson: precomputed.parsedJson, strict: undefined };
  }
  const body = parsedBodyOf(rawContent);
  return withSpanSync(
    'md.parseWithFallback',
    { attributes: { 'body.bytes': body.length, 'doc.name': document.guid } },
    () => {
      const parseOpts = buildParseOpts(embedResolver);
      let strict = true;
      const parsedJson = parseWithFallback(body, {
        parse: (markdown) => {
          try {
            return mdManager.parse(markdown, parseOpts);
          } catch (error) {
            strict = false;
            throw error;
          }
        },
      });
      return { parsedJson, strict };
    },
  );
}

function buildParseOpts(embedResolver: EmbedResolverArg):
  | {
      resolveEmbed: EmbedResolverContext['resolveEmbed'];
      resolveSize?: EmbedResolverContext['resolveSize'];
      sourcePath: string;
    }
  | undefined {
  return embedResolver
    ? {
        resolveEmbed: embedResolver.resolveEmbed,
        resolveSize: embedResolver.resolveSize,
        sourcePath: embedResolver.sourcePath,
      }
    : undefined;
}

function serializeFragmentBody(xmlFragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
}

function reportPairedDeriveLoss(
  detect: DeriveLossDetectOptions,
  pendingBody: string,
  parsedJson: JSONContent,
  xmlFragment: Y.XmlFragment,
  parseOpts: ReturnType<typeof buildParseOpts>,
): void {
  const rebuiltBody = serializeFragmentBody(xmlFragment);
  const ytextDerivedBody = mdManager.serialize(parsedJson);
  const baselineBody = mdManager.serialize(
    mdManager.parseWithFallback(parsedBodyOf(detect.baselineFullMd), parseOpts),
  );
  detect.report({
    pendingBody,
    baselineBody,
    ytextDerivedBody,
    rebuiltBody,
  });
}

export function observeAppliedDeriveLoss<T>(
  documentPath: string,
  document: Y.Doc,
  report: DeriveLossDetectOptions['report'],
  embedResolver: EmbedResolverArg,
  apply: () => T,
): T {
  const xmlFragment = document.getXmlFragment('default');
  const baselineFullMd = document.getText('source').toString();
  let pendingBody: string;
  try {
    pendingBody = serializeFragmentBody(xmlFragment);
  } catch (error) {
    log.warn(
      { 'doc.name': documentPath, err: error },
      'Derive-loss detection could not read the open document before a committed publish, so the publish goes ahead unchecked',
    );
    return apply();
  }
  const result = apply();
  try {
    const parseOpts = buildParseOpts(embedResolver);
    reportPairedDeriveLoss(
      { report, baselineFullMd },
      pendingBody,
      mdManager.parseWithFallback(parsedBodyOf(document.getText('source').toString()), parseOpts),
      xmlFragment,
      parseOpts,
    );
  } catch (error) {
    log.warn(
      { 'doc.name': documentPath, err: error },
      'Derive-loss detection failed after a committed publish was applied, so the publish stands unchecked',
    );
  }
  return result;
}

/**
 * Applies raw composed bytes to Y.Text via an incremental line-aligned diff and derives
 * XmlFragment via parse. Must run inside an outer `doc.transact(..., origin)` block for atomicity
 * and the per-session frozen origin identity (precedent #per-session-actor-identity).
 */
export type ComposeWriteSurface =
  | 'agent'
  | 'file-watcher'
  | 'managed-rename'
  | 'undo'
  | 'frontmatter';

export function composeAndWriteRawBody(
  document: Y.Doc,
  rawContent: string,
  surface: ComposeWriteSurface,
  embedResolver?: EmbedResolverArg,
  precomputed?: PrecomputedParse,
  detect?: DeriveLossDetectOptions,
  liveDocument?: Y.Doc,
  write?: AgentWriteContext,
): void {
  withSpanSync(
    'bridge.composeAndWriteRawBody',
    {
      attributes: {
        surface,
        'body.bytes': rawContent.length,
        'doc.name': document.guid,
      },
    },
    () => {
      const xmlFragment = document.getXmlFragment('default');
      const ytext = document.getText('source');
      const currentYText = ytext.toString();
      const remembering =
        precomputed === undefined && detect === undefined ? liveDocument : undefined;

      if (
        remembering !== undefined &&
        deriveAppendedTail(
          document,
          remembering,
          currentYText,
          rawContent,
          buildParseOpts(embedResolver),
          write && ((stateGrowth) => write.admit(rawContent, stateGrowth)),
        )
      ) {
        setActiveSpanAttributes({ 'bridge.derive': 'appended-tail' });
        return;
      }
      write?.admit(rawContent, 'unbounded');

      const { parsedJson, strict } = parseBodyWithPrecompute(
        document,
        rawContent,
        embedResolver,
        precomputed,
      );
      const pmNode = schema.nodeFromJSON(parsedJson);

      const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

      const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

      if (currentYText !== rawContent) {
        applyFastDiff(ytext, currentYText, rawContent);
      }

      const meta = { mapping: new Map(), isOMark: new Map() };
      updateYFragment(document, xmlFragment, derivedNode, meta);
      if (remembering !== undefined && strict !== undefined) {
        rememberDerivedSource(remembering, rawContent, strict);
      }

      if (detect && pendingBody !== undefined) {
        reportPairedDeriveLoss(
          detect,
          pendingBody,
          parsedJson,
          xmlFragment,
          buildParseOpts(embedResolver),
        );
      }
    },
    isStagingRequest,
  );
}

export function replaceRawBody(
  document: Y.Doc,
  rawContent: string,
  embedResolver?: EmbedResolverArg,
  precomputed?: PrecomputedParse,
  detect?: DeriveLossDetectOptions,
): void {
  withSpanSync(
    'bridge.replaceRawBody',
    {
      attributes: {
        'body.bytes': rawContent.length,
        'doc.name': document.guid,
      },
    },
    () => {
      const xmlFragment = document.getXmlFragment('default');
      const ytext = document.getText('source');

      const { parsedJson } = parseBodyWithPrecompute(
        document,
        rawContent,
        embedResolver,
        precomputed,
      );
      const pmNode = schema.nodeFromJSON(parsedJson);

      const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

      const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

      const currentText = ytext.toString();
      if (currentText !== rawContent) {
        ytext.delete(0, currentText.length);
        ytext.insert(0, rawContent);
      }

      const meta = { mapping: new Map(), isOMark: new Map() };
      updateYFragment(document, xmlFragment, derivedNode, meta);

      if (detect && pendingBody !== undefined) {
        reportPairedDeriveLoss(
          detect,
          pendingBody,
          parsedJson,
          xmlFragment,
          buildParseOpts(embedResolver),
        );
      }
    },
  );
}

/**
 * Pre-state contract: `Y.UndoManager.undo()` has already mutated ytext to the post-undo bytes
 * (those bytes ARE the user's intended post-undo source form per Y.Text-is-truth, precedent #ytext-is-truth).
 */
export function deriveFragmentFromYtext(
  document: Y.Doc,
  embedResolver?: EmbedResolverArg,
  detect?: DeriveLossDetectOptions,
): void {
  const xmlFragment = document.getXmlFragment('default');
  const ytext = document.getText('source');

  const fullMd = ytext.toString();
  const parseOpts = buildParseOpts(embedResolver);
  const parsedJson = mdManager.parseWithFallback(parsedBodyOf(fullMd), parseOpts);
  const pmNode = schema.nodeFromJSON(parsedJson);

  const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

  const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(document, xmlFragment, derivedNode, meta);

  if (detect && pendingBody !== undefined) {
    reportPairedDeriveLoss(detect, pendingBody, parsedJson, xmlFragment, parseOpts);
  }
}
