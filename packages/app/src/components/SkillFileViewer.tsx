import { SKILL_FILE_ASSET_EXT, storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import { skillFileLiveDocName, skillLiveDocName } from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { isProtectedSkillName } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { Trans, useLingui } from '@lingui/react/macro';
import { Eye, Pencil } from 'lucide-react';
import { type RefObject, type SetStateAction, useEffect, useRef, useState } from 'react';
import { AssetPreviewBody } from '@/components/AssetPreview';
import { EntityName } from '@/components/entity-name';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import type { SkillFileView } from '@/components/navigation-targets';
import { ProseFindBar } from '@/components/ProseFindBar';
import { SkillMarkdownLoader } from '@/components/SkillMarkdownLoader';
import { SkillMarkdownViewer } from '@/components/SkillMarkdownViewer';
import { Button } from '@/components/ui/base-button';
import { useListedAssetClass } from '@/editor/components/asset-upload-view';
import { useFindInViewer } from '@/hooks/use-find-in-viewer';
import { viewerExtensionOf } from '@/lib/asset-view';
import { machineSkillsHidden } from '@/lib/device-skills';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { subscribeToReturn } from '@/lib/return-refresh';
import { useCanChangeSkillsIn } from '@/lib/skill-change-access';
import {
  checkSkillFileText,
  loadSkillFileText,
  type SkillFileCheck,
  type StoredSkillFile,
  writeSkillFile,
} from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { useFileWriteKey } from '@/lib/use-file-write-key';

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx']);
const OUTSIDE_CHANGE_CHECK_MS = 2_000;
const OUTSIDE_CHANGE_CHECK_DEADLINE_MS = 10_000;
const RETRY_DELAY_CAP_MS = 30_000;

export type SkillFileDraft = {
  readonly content: string;
  readonly base: string;
  readonly sendBase: boolean;
  readonly stale?: true;
};

type ShownFile = { readonly text: string; readonly revision?: string };

type SkillFileLoad = (signal: AbortSignal) => ReturnType<typeof loadSkillFileText>;
type SkillFileChangeCheck = (
  revision: string | undefined,
  signal: AbortSignal,
) => Promise<SkillFileCheck>;

function retryDelay(failures: number): number {
  return Math.min(OUTSIDE_CHANGE_CHECK_MS * 2 ** Math.max(0, failures), RETRY_DELAY_CAP_MS);
}

function shownFile(text: string, revision: string | undefined): ShownFile {
  return revision === undefined ? { text } : { text, revision };
}

function useOutsideChangeRefresh(
  enabled: boolean,
  checkFile: SkillFileChangeCheck,
  shown: RefObject<ShownFile | null>,
  onChanged: () => void,
): boolean {
  const checkRef = useRef(checkFile);
  const onChangedRef = useRef(onChanged);
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    checkRef.current = checkFile;
    onChangedRef.current = onChanged;
  });
  useEffect(() => {
    if (!enabled || stopped) return;
    let ended = false;
    let inFlight: AbortController | null = null;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(check, retryDelay(failures));
    };
    const settle = (result: SkillFileCheck) => {
      if (ended) return;
      if (result.kind === 'failed') {
        if (result.status === 404 || result.status === 415) {
          setStopped(true);
          return;
        }
        failures += 1;
        schedule();
        return;
      }
      failures = 0;
      if (result.kind === 'changed') {
        const changed = result.text !== shown.current?.text;
        shown.current = shownFile(result.text, result.revision);
        if (changed) onChangedRef.current();
      }
      schedule();
    };
    function check() {
      clearTimeout(timer);
      const current = shown.current;
      if (ended || inFlight !== null) return;
      if (current === null || document.visibilityState !== 'visible') {
        schedule();
        return;
      }
      const controller = new AbortController();
      inFlight = controller;
      const deadline = setTimeout(() => controller.abort(), OUTSIDE_CHANGE_CHECK_DEADLINE_MS);
      void checkRef.current(current.revision, controller.signal).then((result) => {
        clearTimeout(deadline);
        inFlight = null;
        settle(result);
      });
    }
    schedule();
    const unsubscribe = subscribeToReturn(check);
    return () => {
      ended = true;
      clearTimeout(timer);
      unsubscribe();
      inFlight?.abort();
    };
  }, [enabled, stopped, shown]);
  return stopped;
}

export function SkillFileViewer({
  scope,
  name,
  path,
  host,
  savedDraft,
  onDraftChange,
  initialView = 'preview',
  onViewChange,
}: {
  scope: SkillScope;
  name: string;
  path: string;
  host?: string;
  savedDraft?: SkillFileDraft | null;
  onDraftChange?: (value: SetStateAction<SkillFileDraft | null>, view: SkillFileView) => void;
  initialView?: SkillFileView;
  onViewChange?: (view: SkillFileView) => void;
}) {
  const { t } = useLingui();
  const skillName = <EntityName>{name}</EntityName>;
  const proseRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inertRef = useRef<HTMLDivElement | null>(null);
  const fileName = path.split('/').pop() ?? path;
  const extension = viewerExtensionOf(fileName).toLowerCase();
  const machineHidden = machineSkillsHidden();
  const canChangeSkillsIn = useCanChangeSkillsIn();
  const machineFile = scope === 'global';
  const [storedFile, setStoredFile] = useState<StoredSkillFile | null>(null);
  const listedStoredClass = useListedAssetClass(storedFile?.assetPath ?? null);
  const storedMediaKind =
    storedFile === null
      ? null
      : storedAssetMediaKind({
          assetClass: listedStoredClass ?? SKILL_FILE_ASSET_EXT,
          name: storedFile.assetPath,
        });
  const editable = machineFile
    ? !machineHidden
    : canChangeSkillsIn(scope) && !isProtectedSkillName(name) && storedFile === null;
  const isMarkdown = MARKDOWN_EXTENSIONS.has(extension);
  const [view, setView] = useState<SkillFileView>(initialView);
  const editing = view === 'source';
  const showSource = editable && (!isMarkdown || editing);
  const { findOpen, setFindOpen } = useFindInViewer(isMarkdown && !showSource ? rootRef : inertRef);
  const [revision, setRevision] = useState(0);
  const [ownDraft, setOwnDraft] = useState<SkillFileDraft | null>(null);
  const draft = savedDraft === undefined ? ownDraft : savedDraft;
  const staleSave = draft?.stale === true;
  const setDraft = (value: SetStateAction<SkillFileDraft | null>) => {
    if (onDraftChange) onDraftChange(value, view);
    else setOwnDraft(value);
  };
  const latestDraftRef = useRef(draft?.content ?? null);
  const shownRef = useRef<ShownFile | null>(null);
  const savingRef = useRef(false);
  const write = useFileWriteKey();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const readFile: SkillFileLoad = (signal) =>
    loadSkillFileText({ scope, name, path, host }, signal);
  const loadShown: SkillFileLoad = (signal) =>
    readFile(signal).then((result) => {
      if (result.ok && !signal.aborted) {
        shownRef.current = shownFile(result.text, result.revision);
        if (result.storedFile !== undefined) setStoredFile(result.storedFile);
      }
      return result;
    });
  const refreshStopped = useOutsideChangeRefresh(
    machineFile && editable && draft === null && !saving,
    (known, signal) => checkSkillFileText({ scope, name, path, host }, known, signal),
    shownRef,
    () => setRevision((current) => current + 1),
  );

  const save = async () => {
    if (draft === null || savingRef.current) return;
    const sent = draft;
    const fileAttempt =
      scope === 'project'
        ? write.begin(
            sent.content,
            JSON.stringify([name, host, path, sent.sendBase ? sent.base : null]),
          )
        : undefined;
    if (fileAttempt === null) {
      setDraft({ ...sent, stale: true });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const result = await writeSkillFile(
      {
        scope,
        name,
        path,
        host,
        content: sent.content,
        ...(fileAttempt === undefined ? {} : { fileAttempt }),
        ...(sent.sendBase ? { base: sent.base } : {}),
      },
      scope === 'project' ? takeBrainRequestScope() : undefined,
    );
    savingRef.current = false;
    setSaving(false);
    if (fileAttempt !== undefined) write.settleSkillWrite(fileAttempt, result);
    if (!result.ok) {
      if (result.conflict === true) {
        setSaveFailed(false);
        setDraft((current) => (current === null ? current : { ...current, stale: true }));
        return;
      }
      const file = <EntityName>{fileName}</EntityName>;
      const detail = <>{result.error}</>;
      toast.show({
        title: (
          <Trans>
            Couldn't save {file}: {detail}
          </Trans>
        ),
        tone: 'error',
      });
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    setDraft((current) =>
      current === null || current.content === sent.content
        ? null
        : { ...current, base: sent.content },
    );
    if (latestDraftRef.current === sent.content) setRevision((current) => current + 1);
  };

  const reloadLatest = () => {
    proseRef.current?.focus();
    latestDraftRef.current = null;
    setDraft(null);
    setRevision((current) => current + 1);
  };

  const storedView =
    storedFile === null || storedMediaKind === null ? null : (
      <AssetPreviewBody assetPath={storedFile.assetPath} mediaKind={storedMediaKind} />
    );
  const viewer = storedFile ? (
    storedView
  ) : showSource ? (
    <LazyTextViewer
      key={revision}
      fileName={fileName}
      extension={extension}
      loadText={loadShown}
      initialDraft={draft?.content ?? null}
      onChange={(text) => {
        latestDraftRef.current = text;
        const shown = shownRef.current;
        setDraft((current) => {
          if (current !== null) return { ...current, content: text };
          if (shown === null) return current;
          return {
            content: text,
            base: shown.text,
            sendBase: !machineFile || shown.revision !== undefined,
          };
        });
      }}
    />
  ) : isMarkdown ? (
    draft === null ? (
      <SkillMarkdownLoader
        key={revision}
        scope={scope}
        name={name}
        path={path}
        fileName={fileName}
        loadText={loadShown}
      />
    ) : (
      <SkillMarkdownViewer
        fileName={fileName}
        text={draft.content}
        linkBaseDocName={skillFileLiveDocName(scope, name, path)}
        skillPathLinkDocName={skillLiveDocName(scope, name)}
      />
    )
  ) : (
    <LazyTextViewer key={revision} fileName={fileName} extension={extension} loadText={loadShown} />
  );

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-col">
      {isMarkdown && !showSource && findOpen ? (
        <ProseFindBar containerRef={proseRef} onClose={() => setFindOpen(false)} />
      ) : null}
      {editable ? (
        <div className="flex shrink-0 items-center gap-1.5 border-border border-b bg-muted/35 px-3 py-1.5 text-muted-foreground text-sm">
          {showSource ? (
            <Pencil className="size-4 shrink-0" aria-hidden />
          ) : (
            <Eye className="size-4 shrink-0" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate">
            {machineFile ? (
              <Trans>File in the {skillName} skill on this machine</Trans>
            ) : (
              <Trans>File in the {skillName} skill</Trans>
            )}
          </span>
          {isMarkdown ? (
            <Button
              type="button"
              size="sm"
              variant="ghost-mono"
              onClick={() => {
                const nextView = editing ? 'preview' : 'source';
                setFindOpen(false);
                setView(nextView);
                onViewChange?.(nextView);
              }}
            >
              {editing ? t`Preview` : t`Edit`}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={draft === null || saving || staleSave}
            onClick={() => void save()}
          >
            {t`Save`}
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1.5 border-border border-b bg-muted/35 px-3 py-2 text-muted-foreground text-sm">
          <Eye className="size-4 shrink-0" aria-hidden />
          <span className="truncate">
            <Trans>Read-only file in the {skillName} skill</Trans>
          </span>
        </div>
      )}
      {staleSave ? (
        <div className="flex shrink-0 items-center gap-2 border-border border-b px-3 py-1.5 text-muted-foreground text-sm">
          <p role="alert" className="min-w-0 flex-1">
            {t`This file changed since you opened it, so your edits were not saved. Copy them, then reload the latest version.`}
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={reloadLatest}>
            {t`Discard edits and reload`}
          </Button>
        </div>
      ) : null}
      <div role="status" className="shrink-0">
        {storedFile !== null && storedMediaKind === null ? (
          <p className="border-border border-b px-3 py-1.5 text-muted-foreground text-sm">
            {t`This file is kept as a stored file, so its contents can't be shown here.`}
          </p>
        ) : null}
        {saveFailed ? (
          <p className="border-border border-b px-3 py-1.5 text-muted-foreground text-sm">
            {t`Not saved. Your edits stay here until you click Save.`}
          </p>
        ) : null}
        {refreshStopped ? (
          <p className="border-border border-b px-3 py-1.5 text-muted-foreground text-sm">
            {t`Changes made outside OpenKnowledge no longer show here. Reopen the file to try again.`}
          </p>
        ) : null}
      </div>
      <div ref={proseRef} tabIndex={-1} className="min-h-0 flex-1 focus-visible:outline-hidden">
        {viewer}
      </div>
    </div>
  );
}
