import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useMatch, useParams, useRouter } from '@tanstack/react-router';
import { use, useLayoutEffect } from 'react';
import {
  addressNameForNavigationTarget,
  documentPathForNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { useDocumentContext } from '@/editor/DocumentContext';
import { brainSkillTabParts, tabParts } from '@/editor/editor-tabs';
import { pageExtensionOf } from '@/lib/listed-entry';
import { useUnresolvedPageAddress } from '@/lib/unresolved-page-address';
import { BrainShown } from './BrainShown';
import { registerBrainEditorRoute } from './brain-switch';
import { EditorActivityRoute } from './EditorActivityRoute';
import { useFileAccess } from './file-access';
import { SetEditorTitleContext } from './ShellDocumentTitle';
import { shellBrainPath } from './shell-paths';

function editorTabName(target: ResolvedNavigationTarget | null): string | null {
  if (target === null || target.kind === 'skills') return null;
  if (target.kind === 'skill-preview') return target.name;
  if (target.kind === 'doc' && target.view === 'studio')
    return brainSkillTabParts(target.documentPath)?.label ?? null;
  const path = documentPathForNavigationTarget(target) ?? addressNameForNavigationTarget(target);
  return path === '' ? null : tabParts(path, pageExtensionOf(path)).baseName;
}

export function BrainEditorRoute() {
  const fileAccess = useFileAccess();
  const { workspace, brain } = useParams({ from: '/$workspace/$brain' });
  const editorShown =
    useMatch({ from: '/$workspace/$brain/_editor', shouldThrow: false }) !== undefined;
  const router = useRouter();
  const { activeTarget, getFocusedRoute } = useDocumentContext();
  const setEditorTitle = use(SetEditorTitleContext);
  const unresolved = useUnresolvedPageAddress();
  const showingBrainEditor = editorShown && fileAccess === null;
  const title = showingBrainEditor && unresolved === null ? editorTabName(activeTarget) : null;
  useLayoutEffect(() => {
    if (setEditorTitle === null || title === null) return;
    setEditorTitle(escapeNameForDisplay(title));
    return () => setEditorTitle(null);
  }, [setEditorTitle, title]);
  const brainPath = shellBrainPath(workspace, brain);
  useLayoutEffect(() => {
    if (editorShown) return registerBrainEditorRoute(router, brainPath, getFocusedRoute);
  }, [editorShown, router, brainPath, getFocusedRoute]);
  return (
    <>
      {showingBrainEditor && <BrainShown brainPath={brainPath} alias={brain} />}
      <EditorActivityRoute editorShown={editorShown} />
    </>
  );
}
