import type {
  CreateFromFolderAnswer,
  CreateFromFolderRefusal,
  FolderOpenAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { type Ref, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import { Input } from '@/components/ui/input';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { BRAIN_NAME_RULE, brainNameIssue } from '@/settings/kit/brain-name';
import { folderName, shownFolderPath } from '../this-mac-folder-path';
import { brainOpenFailureMessage, brainOpenFailureTitle } from './brain-open-failure-copy';
import {
  createFromFolderInWindow,
  type OpenFolderDestination,
  requestFolderInWindow,
} from './open-folder';
import { windowBridge } from './window-bridge';

interface OpenFolderRequest {
  readonly startAt?: string;
  readonly destination?: OpenFolderDestination;
}

const THIS_COMPUTER: OpenFolderDestination = { kind: 'this-computer' };

const requests = new Set<(request: OpenFolderRequest) => void>();

export function openFolderDialog(request: OpenFolderRequest = {}) {
  for (const show of requests) show(request);
}

export function OpenFolderDialogHost() {
  const [request, setRequest] = useState<OpenFolderRequest | null>(null);
  useEffect(() => {
    const show = (next: OpenFolderRequest) => setRequest((current) => current ?? next);
    requests.add(show);
    const unsubscribe = subscribeLocalMenuAction(['open-folder'], () => show({}));
    return () => {
      requests.delete(show);
      unsubscribe();
    };
  }, []);
  return request === null ? null : (
    <OpenFolderDialog
      startAt={request.startAt}
      destination={request.destination ?? THIS_COMPUTER}
      close={() => setRequest(null)}
    />
  );
}

type WorkspaceDestination = Extract<OpenFolderDestination, { kind: 'workspace' }>;

function Audience({ workspace }: { workspace: WorkspaceDestination }) {
  if (workspace.workspaceKind !== 'team') return <Trans>Only you can open it.</Trans>;
  const { workspaceName } = workspace;
  return (
    <Trans>
      Everyone in{' '}
      <bdi translate="no" className="font-medium">
        {workspaceName}
      </bdi>{' '}
      can open it.
    </Trans>
  );
}

function DestinationDescription({
  destination,
  withAudience,
}: {
  destination: OpenFolderDestination;
  withAudience: boolean;
}) {
  if (destination.kind === 'this-computer')
    return <Trans>Turn an existing folder on your computer into a brain.</Trans>;
  const { workspaceName } = destination;
  return (
    <>
      <Trans>
        Turn an existing folder on your computer into a brain in{' '}
        <bdi translate="no" className="font-medium">
          {workspaceName}
        </bdi>
        .
      </Trans>
      {withAudience ? (
        <>
          {' '}
          <Audience workspace={destination} />
        </>
      ) : null}
    </>
  );
}

function assertNeverCreateAnswer(answer: never): never {
  throw new Error(`Unhandled create-from-folder answer ${JSON.stringify(answer)}`);
}

function FolderCaption({ destination }: { destination: OpenFolderDestination }) {
  if (destination.kind === 'this-computer')
    return (
      <Trans>
        OpenKnowledge works on the files in this folder. Nothing is copied or moved, and your edits
        change these files.
      </Trans>
    );
  return (
    <Trans>
      Nothing uploads until you confirm. The folder stays where it is and keeps syncing with the
      brain, so edits in either place change these files.
    </Trans>
  );
}

type Consent = Extract<CreateFromFolderAnswer, { kind: 'consent-needed' }>;

function ConsentSummary({
  consent,
  name,
  workspace,
  alreadyMade,
  ref,
}: {
  consent: Consent;
  name: string;
  workspace: WorkspaceDestination;
  alreadyMade: boolean;
  ref: Ref<HTMLFieldSetElement>;
}) {
  const { t } = useLingui();
  const figures = useId();
  const audience = useId();
  const { files } = consent;
  const fileCount = t`${plural(files, { one: '# file', other: '# files' })}`;
  const size = formatLocalizedFileSize(consent.bytes);
  const { workspaceName } = workspace;
  return (
    <fieldset
      ref={ref}
      tabIndex={-1}
      aria-labelledby={`${figures} ${audience}`}
      className="min-w-0 space-y-3 text-sm wrap-break-word focus:outline-hidden"
    >
      <p id={figures}>
        {consent.countComplete ? (
          <Trans>
            The folder holds {fileCount} ({size}).
          </Trans>
        ) : (
          <Trans>
            The folder holds at least {fileCount} (at least {size}).
          </Trans>
        )}{' '}
        {alreadyMade ? (
          <Trans>
            Upload adds the folder's files to the brain named{' '}
            <bdi className="font-medium">{name}</bdi> in{' '}
            <bdi translate="no" className="font-medium">
              {workspaceName}
            </bdi>
            .
          </Trans>
        ) : (
          <Trans>
            Upload makes a new brain named <bdi className="font-medium">{name}</bdi> in{' '}
            <bdi translate="no" className="font-medium">
              {workspaceName}
            </bdi>{' '}
            from the folder.
          </Trans>
        )}
      </p>
      <p id={audience}>
        <Audience workspace={workspace} />
      </p>
      <p className="text-muted-foreground">
        <Trans>The folder stays where it is and keeps syncing with the brain.</Trans>
      </p>
    </fieldset>
  );
}

function SubmitLabel({
  destination,
  pending,
  consent,
}: {
  destination: OpenFolderDestination;
  pending: Pending;
  consent: boolean;
}) {
  if (pending === 'open') return <Trans>Opening</Trans>;
  if (pending === 'create') return <Trans>Creating</Trans>;
  if (destination.kind === 'this-computer') return <Trans>Open folder</Trans>;
  return consent ? <Trans>Upload</Trans> : <Trans>Continue</Trans>;
}

type Pending = 'browse' | 'open' | 'create' | null;

function OpenFolderDialog({
  startAt,
  destination,
  close,
}: {
  startAt?: string;
  destination: OpenFolderDestination;
  close: () => void;
}) {
  const router = useRouter();
  const bridge = windowBridge();
  const browse = useRef<HTMLButtonElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLFieldSetElement>(null);
  const focusNext = useRef<'browse' | 'summary' | null>(null);
  const form = useId();
  const caption = useId();
  const nameId = useId();
  const issueId = useId();
  const [selected, setSelected] = useState<Extract<FolderOpenAnswer, { kind: 'selected' }> | null>(
    null,
  );
  const [name, setName] = useState('');
  const [pending, setPending] = useState<Pending>(null);
  const attempt = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [consent, setConsent] = useState<Consent | null>(null);
  const [made, setMade] = useState<{
    readonly selection: string;
    readonly consented: boolean;
  } | null>(null);
  const { t } = useLingui();
  useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    (target === 'browse' ? browse : summary).current?.focus();
  });
  const defaultName = selected === null ? '' : folderName(selected.folder, bridge.platform);
  const parsed = BRAIN_NAME_RULE.safeParse(name);
  const nameValid =
    parsed.success || (destination.kind === 'this-computer' && name === defaultName);
  const issue =
    name.trim() !== '' && !nameValid && !parsed.success
      ? brainNameIssue(parsed.error.issues[0])
      : null;

  function refusalCopy(reason: CreateFromFolderRefusal, workspaceName: string): string {
    switch (reason) {
      case 'folder-gone':
        return t`That folder is no longer there. Use Browse to choose a folder.`;
      case 'folder-in-use':
        return t`This folder already syncs with a brain. Use Browse to choose another folder.`;
      case 'folder-not-supported':
        return t`This folder can't become a brain. Use Browse to choose another folder.`;
      case 'git-branches':
        return t`A Git repository in this folder can't be synced as it is. Check it in Git, then try again.`;
      case 'sign-in':
        return t`Sign in to your cloud account, then try again.`;
      case 'no-permission':
        return t`You can't create a brain in ${workspaceName}.`;
      case 'update-app':
        return t`The cloud needs a newer version of OpenKnowledge. Update the app, then try again.`;
      case 'try-again':
        return t`Couldn't create the brain. Try again.`;
    }
  }

  function backToFolder(gone: boolean) {
    setConsent(null);
    if (!gone) return;
    setSelected(null);
    setName('');
    focusNext.current = 'browse';
  }

  async function create(
    workspace: WorkspaceDestination,
    picked: Extract<FolderOpenAnswer, { kind: 'selected' }>,
  ) {
    const uploadConsent = consent !== null || (made?.selection === picked.id && made.consented);
    setPending('create');
    setError(null);
    try {
      const answer = await createFromFolderInWindow(
        router,
        {
          selection: { id: picked.id },
          name: name.trim(),
          workspaceId: workspace.workspaceId,
          uploadConsent,
        },
        close,
      );
      switch (answer.kind) {
        case 'consent-needed':
          setConsent(answer);
          setError(null);
          focusNext.current = 'summary';
          break;
        case 'refused':
          backToFolder(answer.reason === 'folder-gone');
          setError(refusalCopy(answer.reason, workspace.workspaceName));
          break;
        case 'made-not-syncing': {
          setMade({ selection: picked.id, consented: uploadConsent });
          backToFolder(false);
          const next =
            answer.reason === 'sign-in' || answer.reason === 'git-branches'
              ? refusalCopy(answer.reason, workspace.workspaceName)
              : t`Try again to finish it.`;
          setError(`${t`The brain was made, but this folder isn't syncing with it yet.`} ${next}`);
          break;
        }
        case 'failed':
          backToFolder(false);
          setError(
            brainOpenFailureMessage(answer.failure) ?? brainOpenFailureTitle(answer.failure),
          );
          break;
        case 'created':
        case 'stopped-waiting':
          break;
        default:
          assertNeverCreateAnswer(answer);
      }
    } catch (failure: unknown) {
      console.warn('[desktop-open-folder] the create-from-folder request failed', failure);
      backToFolder(false);
      setError(t`Couldn't create the brain. Try again.`);
    }
    setPending(null);
  }

  async function act(action: 'browse' | 'open') {
    if (pending !== null) return;
    if (action === 'open') {
      if (selected === null || !nameValid) return;
      if (destination.kind === 'workspace') {
        await create(destination, selected);
        return;
      }
    }
    const current = new AbortController();
    attempt.current = current;
    setPending(action);
    try {
      const answer = await requestFolderInWindow(
        router,
        action === 'open' && selected !== null
          ? { selection: { id: selected.id, initialName: name === defaultName ? undefined : name } }
          : { startAt: selected?.folder ?? startAt },
        close,
        current.signal,
      );
      if (answer.kind === 'selected') {
        setSelected(answer);
        setName(folderName(answer.folder, bridge.platform));
        setError(null);
      } else if (answer.kind === 'failed') {
        const gone = answer.failure.kind === 'folder-not-found';
        if (action === 'browse' || gone) {
          setSelected(null);
          setName('');
        }
        if (gone) browse.current?.focus();
        setError(
          gone
            ? t`That folder is no longer there. Use Browse to choose a folder.`
            : (brainOpenFailureMessage(answer.failure) ?? brainOpenFailureTitle(answer.failure)),
        );
      }
    } catch (failure: unknown) {
      console.warn(`[desktop-open-folder] the ${action} request failed`, failure);
      setError(
        action === 'browse'
          ? t`Couldn't choose a folder. Use Browse to try again.`
          : t`Couldn't open this brain`,
      );
    }
    setPending(null);
  }

  function dismiss() {
    if (pending === 'browse' || pending === 'create') return;
    if (pending === 'open') attempt.current?.abort();
    close();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        initialFocus={browse}
        closeDisabled={pending === 'browse' || pending === 'create'}
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Open a folder</Trans>
          </DialogTitle>
          <DialogDescription className="wrap-break-word">
            <DestinationDescription destination={destination} withAudience={consent === null} />
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <form
            id={form}
            className="space-y-6"
            onSubmit={(event) => {
              event.preventDefault();
              submit.current?.focus();
              void act('open');
            }}
          >
            {consent !== null && destination.kind === 'workspace' ? (
              <ConsentSummary
                ref={summary}
                consent={consent}
                name={name.trim()}
                workspace={destination}
                alreadyMade={made !== null && made.selection === selected?.id}
              />
            ) : (
              <>
                <fieldset className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-2 text-sm font-medium">
                    <Trans>Folder</Trans>
                  </legend>
                  <div className="flex items-center gap-2">
                    <div
                      role="status"
                      className="min-w-0 flex-1 rounded-md border border-input bg-muted/50 px-2.5 py-1 text-sm wrap-break-word"
                    >
                      {selected === null ? (
                        <span>
                          <Trans>No folder selected. Use Browse to choose a folder.</Trans>
                        </span>
                      ) : (
                        <bdi dir="ltr">
                          {shownFolderPath(selected.folder, bridge.config.homeDirectory ?? null)}
                        </bdi>
                      )}
                    </div>
                    <Button
                      ref={browse}
                      type="button"
                      variant="outline"
                      disabled={pending !== null}
                      focusableWhenDisabled={pending !== null}
                      aria-busy={pending === 'browse' || undefined}
                      aria-describedby={caption}
                      onClick={() => void act('browse')}
                    >
                      <Trans>Browse</Trans>
                    </Button>
                  </div>
                  <p id={caption} className="text-1sm text-muted-foreground">
                    <FolderCaption destination={destination} />
                  </p>
                  {error === null ? null : (
                    <p role="alert" className="text-1sm text-destructive wrap-break-word">
                      {error}
                    </p>
                  )}
                </fieldset>
                <div className="flex flex-col gap-2">
                  <Label htmlFor={nameId}>
                    <Trans>Brain name</Trans>
                  </Label>
                  <Input
                    id={nameId}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={selected === null || pending !== null}
                    aria-invalid={issue !== null}
                    aria-describedby={issue === null ? undefined : issueId}
                    autoComplete="off"
                  />
                  {issue === null ? null : (
                    <p role="alert" id={issueId} className="text-1sm text-destructive">
                      {issue}
                    </p>
                  )}
                </div>
              </>
            )}
          </form>
        </DialogBody>
        <DialogFooter>
          <p role="status" className="sr-only">
            {pending === 'open' ? (
              <span>
                <Trans>Opening</Trans>
              </span>
            ) : null}
            {pending === 'create' ? (
              <span>
                <Trans>Creating the brain</Trans>
              </span>
            ) : null}
          </p>
          {consent === null ? (
            <Button
              type="button"
              variant="outline"
              disabled={pending === 'browse' || pending === 'create'}
              onClick={dismiss}
            >
              <Trans>Cancel</Trans>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={pending === 'create'}
              onClick={() => {
                setConsent(null);
                focusNext.current = 'browse';
              }}
            >
              <Trans>Back</Trans>
            </Button>
          )}
          <Button
            ref={submit}
            form={form}
            type="submit"
            disabled={selected === null || !nameValid || pending !== null}
            focusableWhenDisabled={pending === 'open' || pending === 'create'}
            aria-busy={pending === 'open' || pending === 'create' || undefined}
          >
            <SubmitLabel destination={destination} pending={pending} consent={consent !== null} />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
