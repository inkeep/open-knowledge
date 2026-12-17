import { isDocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import type { LoneFileLinkOutcome } from '@inkeep/openknowledge-core/shell-bridge';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import {
  decodeHrefPath,
  encodeHrefPath,
} from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import {
  revealLinkedFile,
  revealOutsideFile,
  showFileLinkOpening,
} from '@/editor/single-file-link-click';
import { pushRoute } from '@/lib/app-route';
import { type Brain, relativeToBrain } from '@/lib/brain-paths';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { hashFromAssetPath } from '@/lib/doc-hash';

export interface ChatFileLinkScope {
  readonly workspace: Brain | null;
  readonly isListedFile: (relPath: string) => boolean;
}

const NO_SCOPE: ChatFileLinkScope = { workspace: null, isListedFile: () => false };

let currentScope: ChatFileLinkScope = NO_SCOPE;

export function setChatFileLinkScope(scope: ChatFileLinkScope | null): void {
  currentScope = scope ?? NO_SCOPE;
}

registerBrainScopeReset(() => setChatFileLinkScope(null));

export function localFilePathOfHref(href: string): string | null {
  if (!href.startsWith('/') || href.startsWith('//')) return null;
  const path = decodeHrefPath(href.split(/[?#]/, 1)[0] ?? '');
  return path === '' || path === '/' ? null : path;
}

type ChatFileTarget =
  | { readonly kind: 'listed'; readonly relPath: string }
  | { readonly kind: 'in-brain'; readonly relPath: string }
  | { readonly kind: 'outside'; readonly absPath: string }
  | { readonly kind: 'outside-markdown'; readonly absPath: string };

function targetOf(path: string, scope: ChatFileLinkScope): ChatFileTarget {
  const relPath =
    scope.workspace === null ? null : relativeToBrain(scope.workspace.contentDir, path);
  if (relPath !== null && relPath !== '.') {
    return scope.isListedFile(relPath)
      ? { kind: 'listed', relPath }
      : { kind: 'in-brain', relPath };
  }
  const rooted = path.replace(/^\/+/, '');
  if (scope.isListedFile(rooted)) return { kind: 'listed', relPath: rooted };
  return isDocExtension(`.${extensionOf(path)}`)
    ? { kind: 'outside-markdown', absPath: path }
    : { kind: 'outside', absPath: path };
}

async function openOutsideMarkdown(absPath: string): Promise<void> {
  const url = `file://${encodeHrefPath(absPath)}`;
  await showFileLinkOpening(
    absPath.split('/').at(-1) ?? absPath,
    async (): Promise<LoneFileLinkOutcome> =>
      (await window.okDesktop?.shell.openFileLink(url).catch(() => 'failed' as const)) ?? 'failed',
  );
}

function assertNeverChatFileTarget(target: never): never {
  throw new Error(`unhandled chat file target: ${JSON.stringify(target)}`);
}

export function openChatFileLink(path: string): void {
  const target = targetOf(path, currentScope);
  switch (target.kind) {
    case 'listed':
      pushRoute(hashFromAssetPath(target.relPath));
      return;
    case 'in-brain':
      void revealLinkedFile(target.relPath);
      return;
    case 'outside':
      void revealOutsideFile(target.absPath);
      return;
    case 'outside-markdown':
      void openOutsideMarkdown(target.absPath);
      return;
    default:
      assertNeverChatFileTarget(target);
  }
}
