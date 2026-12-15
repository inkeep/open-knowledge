import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type LoneFileLinkOutcome,
  type LoneFileLinkRequest,
  loneFileLinkPathAsWritten,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  classifyMarkdownHref,
  classifyWikiLinkTarget,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import {
  createTargetNamespace,
  resolveName,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  resolveWikiLinkTargetDocName,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { msg } from '@lingui/core/macro';
import { createElement, type ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';

const URL_SCHEME_RE = /^([a-z][a-z\d+.-]*):/i;
const MARKDOWN_FILE_RE = /\.mdx?$/i;

type LoneFileLinkRefusal = Exclude<LoneFileLinkOutcome, 'opened'>;
type RevealRefusalReason = Extract<
  Awaited<ReturnType<OkDesktopBridge['shell']['revealAsset']>>,
  { ok: false }
>['reason'];

const REVEAL_REFUSALS = {
  'not-found': 'not-found',
  'path-escape': 'blocked',
  'resolve-error': 'failed',
} as const satisfies Record<RevealRefusalReason, LoneFileLinkRefusal>;

function namesThisNote(link: LoneFileLinkRequest, noteDocName: string): boolean {
  const pages = createTargetNamespace('document', [noteDocName]);
  if (link.kind === 'markdown') {
    const target = classifyMarkdownHref(link.text, noteDocName);
    return target?.kind === 'doc' && resolveName(pages, target.docName) === noteDocName;
  }
  const resolved = resolveWikiLinkTargetDocName(link.text, {
    pages,
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
  return resolved === noteDocName;
}

function namesAFile(text: string): boolean {
  if (text === '' || text.startsWith('#')) return false;
  const scheme = URL_SCHEME_RE.exec(text)?.[1];
  return scheme === undefined || scheme.length === 1 || scheme.toLowerCase() === 'file';
}

export function linksToAnotherFile(link: LoneFileLinkRequest, noteDocName: string): boolean {
  const text = link.text.trim();
  if (!namesAFile(text)) return false;
  return URL_SCHEME_RE.test(text) || !namesThisNote(link, noteDocName);
}

function leafName(path: string, linkText: string): string {
  return path.split(/[/\\]/).findLast((segment) => segment !== '') ?? linkText.trim();
}

function refusalMessage(outcome: LoneFileLinkRefusal, name: string) {
  const fileName = renderEntityName(name);
  switch (outcome) {
    case 'ambiguous':
      return renderLocalizedMessage(
        msg({
          message:
            "Couldn't open {fileName}. Multiple files match. Include the extension in the link.",
        }),
        { fileName },
      );
    case 'not-found':
      return renderLocalizedMessage(msg({ message: "Couldn't find {fileName}." }), { fileName });
    case 'blocked':
      return renderLocalizedMessage(msg({ message: "{fileName} can't be opened from here." }), {
        fileName,
      });
    case 'failed':
      return renderLocalizedMessage(msg({ message: "Couldn't open {fileName}." }), { fileName });
  }
}

async function requestOpen(link: LoneFileLinkRequest): Promise<LoneFileLinkOutcome> {
  try {
    return (await window.okDesktop?.loneFile?.openLink(link)) ?? 'failed';
  } catch {
    return 'failed';
  }
}

async function requestReveal(relPath: string): Promise<LoneFileLinkRefusal | null> {
  try {
    const result = await window.okDesktop?.shell.revealAsset(relPath);
    if (result === undefined) return 'failed';
    return result.ok ? null : REVEAL_REFUSALS[result.reason];
  } catch {
    return 'failed';
  }
}

type RevealExternalRefusalReason = Extract<
  Awaited<ReturnType<OkDesktopBridge['shell']['revealExternal']>>,
  { ok: false }
>['reason'];

const REVEAL_EXTERNAL_REFUSALS = {
  'not-found': 'not-found',
  'invalid-path': 'blocked',
  error: 'failed',
} as const satisfies Record<RevealExternalRefusalReason, LoneFileLinkRefusal>;

async function requestRevealExternal(absPath: string): Promise<LoneFileLinkRefusal | null> {
  try {
    const result = await window.okDesktop?.shell.revealExternal(absPath);
    if (result === undefined) return 'failed';
    return result.ok ? null : REVEAL_EXTERNAL_REFUSALS[result.reason];
  } catch {
    return 'failed';
  }
}

export async function revealOutsideFile(absPath: string): Promise<void> {
  const refusal = await requestRevealExternal(absPath);
  if (refusal === null) return;
  toast.show({
    title: refusalMessage(refusal, leafName(absPath, absPath)),
    tone: 'error',
  });
}

export async function revealLinkedFile(relPath: string): Promise<void> {
  const refusal = await requestReveal(relPath);
  if (refusal === null) return;
  toast.show({
    title: refusalMessage(refusal, leafName(relPath, relPath)),
    tone: 'error',
  });
}

export function folderFileLink(relPath: string): LoneFileLinkRequest {
  return { text: relPath.split('/').map(encodeURIComponent).join('/'), kind: 'markdown' };
}

export function fileEmbedLink(
  src: string,
  inFolderPath: string | null,
): LoneFileLinkRequest | null {
  if (!namesAFile(src.trim())) return null;
  if (src.startsWith('/') && inFolderPath !== null) return folderFileLink(inFolderPath);
  return { text: src, kind: 'markdown' };
}

const OPENING_NOTICE_HANDOFF_LIMIT_MS = 250;

function showMarkdownOpeningNotice(fileName: ReactNode) {
  const presented = Promise.withResolvers<void>();
  let deadline: number | undefined;
  const finish = () => {
    window.clearTimeout(deadline);
    window.removeEventListener('blur', finish);
    deadline = undefined;
    presented.resolve();
  };
  if (document.hasFocus()) {
    deadline = window.setTimeout(finish, OPENING_NOTICE_HANDOFF_LIMIT_MS);
    window.addEventListener('blur', finish);
  } else presented.resolve();
  const title = createElement(
    'span',
    {
      ref: (element: HTMLSpanElement | null) => {
        if (element === null) return;
        const waitForVisibleTitle = () => {
          if (deadline === undefined) return;
          if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
            requestAnimationFrame(waitForVisibleTitle);
            return;
          }
          const card = element.closest('[data-slot="notice-card"]') ?? element;
          void Promise.allSettled(card.getAnimations().map((entry) => entry.finished)).then(() =>
            requestAnimationFrame(() => requestAnimationFrame(finish)),
          );
        };
        requestAnimationFrame(waitForVisibleTitle);
      },
    },
    renderLocalizedMessage(msg({ message: 'Opening {fileName}…' }), { fileName }),
  );
  return {
    id: toast.show({ title, lifetime: { kind: 'loading' } }),
    presented: presented.promise,
  };
}

export async function showFileLinkOpening(
  linkedName: string,
  open: () => Promise<LoneFileLinkOutcome>,
  refusedNameOf: (outcome: LoneFileLinkRefusal) => string = () => linkedName,
  opensNote: boolean = MARKDOWN_FILE_RE.test(linkedName),
): Promise<void> {
  const fileName = renderEntityName(linkedName);
  const progress = opensNote ? showMarkdownOpeningNotice(fileName) : undefined;
  const outcome = await (progress === undefined ? open() : progress.presented.then(open));
  if (outcome === 'opened') {
    if (progress !== undefined) toast.clear(progress.id);
    return;
  }
  toast.show({
    id: progress?.id,
    title: refusalMessage(outcome, refusedNameOf(outcome)),
    tone: 'error',
  });
}

function linksToNote(link: LoneFileLinkRequest, linkedName: string): boolean {
  return link.kind === 'wiki'
    ? classifyWikiLinkTarget(link.text, null)?.kind === 'doc'
    : MARKDOWN_FILE_RE.test(linkedName);
}

export async function openLinkedFile(link: LoneFileLinkRequest): Promise<void> {
  const linkedName = leafName(loneFileLinkPathAsWritten(link), link.text);
  await showFileLinkOpening(
    linkedName,
    () => requestOpen(link),
    () => linkedName,
    linksToNote(link, linkedName),
  );
}

export function claimSingleFileLinkClick(
  link: LoneFileLinkRequest,
  noteDocName: string,
  gesture: { readonly repeat: boolean },
): boolean | null {
  const host = readLocalSingleFileHost();
  if (host === null || !linksToAnotherFile(link, noteDocName)) return null;
  if (host === 'browser') return false;
  if (!gesture.repeat) void openLinkedFile(link);
  return true;
}
