import {
  htmlAttributeUrl,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { msg } from '@lingui/core/macro';
import type { Editor, NodeViewProps } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import type { Transaction } from '@tiptap/pm/state';
import { useEffect, useEffectEvent, useRef } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { assetFileName } from '@/lib/asset-file-name';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { assetPathOfSrc } from '../components/asset-upload-view.ts';
import type { PropUploadTarget } from '../components/PropPanel.tsx';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import type { JsxElementTarget, JsxTargetLoss } from './jsx-node-target.ts';

export function usePeerRemoval(
  { editor, getPos }: { editor: Editor; getPos: NodeViewProps['getPos'] },
  panelOpen: boolean,
  onRemoved: () => void,
): void {
  const reportRemoval = useEffectEvent(onRemoved);
  useEffect(() => {
    if (!panelOpen) return;
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged && isChangeOrigin(transaction) && getPos() === undefined) {
        reportRemoval();
      }
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, getPos, panelOpen]);
}

function showUnusedUpload(url: string): void {
  const name = renderEntityName(assetFileName(assetPathOfSrc(url) ?? url));
  toast.show({
    title: renderLocalizedMessage(
      msg({
        message:
          '{name} is not used by this component. To use it, pick it in Properties once it is listed there.',
      }),
      { name },
    ),
    tone: 'info',
  });
}

function showUploadBehindSpread(url: string): void {
  const name = renderEntityName(assetFileName(assetPathOfSrc(url) ?? url));
  toast.show({
    title: renderLocalizedMessage(
      msg({
        message:
          'This tag does not share {name} on a shared page while it spreads other attributes. To share it from this tag, remove the spread in Markdown source.',
      }),
      { name },
    ),
    tone: 'info',
  });
}

function fieldOf({ node }: JsxElementTarget, propName: string): string {
  const props = node.attrs.props ?? {};
  return JSON.stringify([props[propName], props.sourceUrl]);
}

interface UploadSubject {
  readonly editor: Editor;
  readonly documentPath: () => string | null;
  readonly locate: () => JsxElementTarget | JsxTargetLoss;
  readonly write: (propName: string, url: string) => void;
  readonly onTargetLost?: (loss: JsxTargetLoss) => void;
}

interface UploadPicks {
  readonly latest: Map<string, object>;
  writing: number;
}

type UploadOwnership = 'none' | 'admitted' | { readonly field: string };

interface WrittenAttribute {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly value?: unknown;
}

function staticText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (
    typeof value !== 'object' ||
    value === null ||
    !('type' in value) ||
    value.type !== 'mdxJsxAttributeValueExpression' ||
    !('value' in value) ||
    typeof value.value !== 'string'
  ) {
    return null;
  }
  try {
    const literal: unknown = JSON.parse(value.value);
    return typeof literal === 'string' ? literal : null;
  } catch {
    return null;
  }
}

function spreads({ node }: JsxElementTarget): boolean {
  const attributes: unknown = node.attrs.attributes;
  return (
    Array.isArray(attributes) &&
    attributes.some((attribute: WrittenAttribute | null) => attribute?.type !== 'mdxJsxAttribute')
  );
}

function writtenAttribute({ node }: JsxElementTarget, name: string): string | null | undefined {
  const attributes: unknown = node.attrs.attributes;
  if (!Array.isArray(attributes)) return undefined;
  const written: WrittenAttribute[] = attributes.filter(
    (attribute: WrittenAttribute | null) => attribute?.name === name,
  );
  if (written.length === 0) return undefined;
  return written.length === 1 ? staticText(written[0]?.value) : null;
}

function savesAsMarkdownImage({ node }: JsxElementTarget): boolean {
  return (
    node.attrs.componentName === 'CommonMarkImage' &&
    node.type.name === 'jsxComponent' &&
    node.attrs.sourceDirty === true
  );
}

function savedImageDestination({ node }: JsxElementTarget): string | null {
  const markdown = getSharedMarkdownManager();
  const saved = markdown.parse(markdown.serialize({ type: 'doc', content: [node.toJSON()] }));
  const image = saved.content?.[0];
  if (image?.type !== 'jsxComponent' || image.attrs?.componentName !== 'CommonMarkImage') {
    return null;
  }
  const destination: unknown = image.attrs.props?.sourceUrl ?? image.attrs.props?.src;
  return typeof destination === 'string' ? destination : null;
}

function writtenAddress(target: JsxElementTarget, propName: string, value: string): string | null {
  const written = writtenAttribute(target, propName);
  if (written === null) return null;
  if (target.node.attrs.componentName !== 'CommonMarkImage') {
    return htmlAttributeUrl(written ?? value);
  }
  const sourceUrl: unknown = target.node.attrs.props?.sourceUrl;
  return written ?? (typeof sourceUrl === 'string' ? sourceUrl : value);
}

type StoredFileUse = 'used' | 'unused' | 'behind-spread';

function storedFileUse(
  documentPath: string | null,
  target: JsxElementTarget,
  propName: string,
  url: string,
): StoredFileUse {
  const value: unknown = target.node.attrs.props?.[propName];
  const written = savesAsMarkdownImage(target)
    ? savedImageDestination(target)
    : typeof value === 'string'
      ? writtenAddress(target, propName, value)
      : null;
  if (written === null) return 'unused';
  const stored = resolveAssetBrainPath(written, documentPath ?? '', { literal: false });
  if (stored !== assetPathOfSrc(url)) return 'unused';
  return spreads(target) && !savesAsMarkdownImage(target) ? 'behind-spread' : 'used';
}

function pickUploadTarget(
  { editor, documentPath, locate, write, onTargetLost }: UploadSubject,
  picks: UploadPicks,
  propName: string,
  signal: AbortSignal,
): PropUploadTarget {
  const pick = {};
  picks.latest.set(propName, pick);
  const picked = locate();
  let pickedField = typeof picked === 'string' ? null : fieldOf(picked, propName);
  let kept = pickedField !== null;
  let ownership: UploadOwnership = 'none';
  function onTransaction({ transaction }: { transaction: Transaction }): void {
    if (!transaction.docChanged) return;
    const now = locate();
    if (picks.writing > 0) {
      if (typeof now !== 'string') pickedField = fieldOf(now, propName);
      return;
    }
    kept = typeof now !== 'string' && fieldOf(now, propName) === pickedField;
    if (!kept) release();
  }
  function release(): void {
    editor.off('transaction', onTransaction);
  }
  if (kept) editor.on('transaction', onTransaction);
  return {
    stillPicked: (url) => {
      release();
      if (picks.latest.get(propName) !== pick) return false;
      if (kept) {
        ownership = 'admitted';
        return true;
      }
      const now = locate();
      if (typeof now === 'string') {
        onTargetLost?.(now);
        showUnusedUpload(url);
        return false;
      }
      const use = storedFileUse(documentPath(), now, propName, url);
      if (use === 'unused') showUnusedUpload(url);
      if (use === 'behind-spread') showUploadBehindSpread(url);
      return false;
    },
    set: (url) => {
      if (ownership === 'none') return;
      if (ownership === 'admitted') {
        ownership = 'none';
      } else {
        const before = locate();
        if (typeof before === 'string' || fieldOf(before, propName) !== ownership.field) return;
      }
      picks.writing += 1;
      try {
        write(propName, url);
      } finally {
        picks.writing -= 1;
      }
      const now = locate();
      if (typeof now !== 'string' && now.node.attrs.props?.[propName] === url) {
        ownership = { field: fieldOf(now, propName) };
      } else {
        showUnusedUpload(url);
      }
    },
    release,
    signal,
  };
}

export function usePropUploadTargets(
  subject: UploadSubject,
): (propName: string) => PropUploadTarget {
  const picks = useRef<UploadPicks>({ latest: new Map(), writing: 0 });
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  return (propName) =>
    pickUploadTarget(
      subject,
      picks.current,
      propName,
      lifetime.current?.signal ?? AbortSignal.abort(),
    );
}
