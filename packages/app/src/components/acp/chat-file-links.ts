import { decodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { revealLinkedFile, revealOutsideFile } from '@/editor/single-file-link-click';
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
  | { readonly kind: 'outside'; readonly absPath: string };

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
  return { kind: 'outside', absPath: path };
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
    default:
      assertNeverChatFileTarget(target);
  }
}
