import type { CreateNewBannerKind } from '@inkeep/openknowledge-core/constants/create-new-banner';
import type { CreateNewBrainFailureReason } from '@inkeep/openknowledge-core/constants/create-new-brain-reason';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { sanitizeFolderName } from '@inkeep/openknowledge-core/utils/sanitize-folder-name';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { TriangleAlertIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { showFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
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
import type { OkDesktopBridge, OkMcpWiringEditorId } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { BRAIN_NAME_RULE, brainNameIssue } from '@/settings/kit/brain-name';

const CHECK_DEBOUNCE_MS = 180;

export type InsideBrain = Omit<Extract<BrainCreateCheckAnswer, { kind: 'nested-project' }>, 'kind'>;

type SettledCheck =
  | { kind: 'idle' }
  | {
      kind: 'answered';
      request: BrainCreateCheckRequest;
      answer: BrainCreateCheckAnswer;
    }
  | { kind: 'unanswered'; request: BrainCreateCheckRequest };

type NestedRefusal =
  | { kind: 'awaiting-check'; message: string }
  | { kind: 'reported'; toastId: ReturnType<typeof showFailureToast> };

export type CreateBrainFailure =
  | {
      readonly kind: 'refused';
      readonly reason: CreateNewBrainFailureReason;
      readonly message: string;
    }
  | { readonly kind: 'not-opened'; readonly message: string | null };

export class CreateBrainError extends Error {
  readonly failure: CreateBrainFailure;

  constructor(failure: CreateBrainFailure) {
    super(failure.message ?? 'The new brain could not be opened.');
    this.name = 'CreateBrainError';
    this.failure = failure;
  }
}

export interface NewLocalBrainInput {
  readonly initialName: string;
  readonly parent: string;
  readonly name: string;
  readonly editors: readonly OkMcpWiringEditorId[];
}

interface CreateBrainDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: OkDesktopBridge;
  checkCreate: (request: BrainCreateCheckRequest) => Promise<BrainCreateCheckAnswer>;
  createBrain: (input: NewLocalBrainInput) => Promise<void>;
  shownBrain: BrainIdentity | null;
  brainName: (brain: BrainIdentity) => string | null;
  openBrain: (inside: InsideBrain) => void;
}

export function joinPathPreview(parent: string, basename: string): string {
  if (parent === '' || basename === '') return '';
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  const trimmed = parent.replace(/[/\\]+$/, '');
  return `${trimmed}${sep}${basename}`;
}

export function basenamePreview(path: string): string {
  if (path === '') return '';
  const segments = path.split(/[/\\]/).filter(Boolean);
  return segments.length > 0 ? (segments[segments.length - 1] ?? path) : path;
}

const UNREADABLE_LOCATION = msg`Could not finalize brain setup. Try again.`;

function createBrainFailureOf(err: unknown): CreateBrainFailure {
  return err instanceof CreateBrainError ? err.failure : { kind: 'not-opened', message: null };
}

function refusalCopy(reason: CreateNewBrainFailureReason): MessageDescriptor | null {
  switch (reason) {
    case 'nested-project':
      return msg`A brain already exists at this location. Pick a different parent folder.`;
    case 'target-not-empty':
      return msg`A non-empty folder already exists at this path. Pick a different folder.`;
    case 'invalid-args':
      return msg`Invalid input — pick a different folder.`;
    case 'mkdir-failed':
      return msg`Could not create the brain folder. Pick a different folder.`;
    case 'discovery-failed':
      return UNREADABLE_LOCATION;
    case 'init-failed':
      return null;
  }
}

export function createBrainFailureText(
  err: unknown,
  translate: (descriptor: MessageDescriptor) => string,
): string {
  const failure = createBrainFailureOf(err);
  const copy = failure.kind === 'refused' ? refusalCopy(failure.reason) : null;
  if (copy !== null) return translate(copy);
  return (
    failure.message ??
    translate(msg`Could not create brain. Try again or pick a different location.`)
  );
}

export function CreateBrainDialog({
  open,
  onOpenChange,
  bridge,
  checkCreate,
  createBrain,
  shownBrain,
  brainName,
  openBrain,
}: CreateBrainDialogProps) {
  const { t } = useLingui();
  const formId = useId();
  const nameInputId = useId();
  const captionId = useId();
  const nameErrorId = useId();
  const [location, setLocation] = useState('');
  const [locationResolving, setLocationResolving] = useState(false);
  const [name, setName] = useState('');
  const [checked, setChecked] = useState<SettledCheck>({ kind: 'idle' });
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [checkNonce, setCheckNonce] = useState(0);

  const firedBanners = useRef<Set<CreateNewBannerKind>>(new Set());
  const nestedRefusal = useRef<NestedRefusal | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!open) return;
    firedBanners.current.clear();
    setSubmitError(null);
    setChecked({ kind: 'idle' });
    setChecking(false);
    setBusy(false);
    setName('');

    let cancelled = false;

    setLocation('');
    setLocationResolving(true);
    bridge.fs
      .defaultProjectsRoot()
      .then((root) => {
        if (!cancelled) setLocation(root);
      })
      .catch((err) => {
        console.warn('[CreateBrainDialog] defaultProjectsRoot probe failed:', err);
      })
      .finally(() => {
        if (!cancelled) setLocationResolving(false);
      });

    const raf = requestAnimationFrame(() => nameInputRef.current?.focus());

    return () => {
      cancelled = true;
      nestedRefusal.current = null;
      cancelAnimationFrame(raf);
    };
  }, [open, bridge]);

  useEffect(() => {
    void checkNonce;
    if (!open || busy) return;
    const request: BrainCreateCheckRequest = { parent: location, name: sanitizeFolderName(name) };
    const refusal = nestedRefusal.current;

    function settleCheck(result: SettledCheck) {
      setChecked(result);
      setChecking(false);
      if (refusal === null || nestedRefusal.current !== refusal) return;

      if (result.kind === 'answered' && result.answer.kind === 'nested-project') {
        nestedRefusal.current = null;
        if (refusal.kind === 'reported') {
          setSubmitError(null);
          toast.clear(refusal.toastId);
        }
      } else if (refusal.kind === 'awaiting-check') {
        setSubmitError(refusal.message);
        nestedRefusal.current = { kind: 'reported', toastId: showFailureToast(refusal.message) };
      }
    }

    if (request.parent === '' || request.name === '') {
      settleCheck({ kind: 'idle' });
      return;
    }
    let current = true;
    setChecking(true);
    const timer = setTimeout(() => {
      checkCreate(request).then(
        (answer) => {
          if (!current) return;
          settleCheck({ kind: 'answered', request, answer });
        },
        (error: unknown) => {
          if (!current) return;
          console.warn('[CreateBrainDialog] location check failed:', error);
          settleCheck({ kind: 'unanswered', request });
        },
      );
    }, CHECK_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, busy, location, name, checkCreate, checkNonce]);

  useEffect(() => {
    if (!open) return;
    const onFocus = () => setCheckNonce((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [open]);

  const answer = checked.kind === 'answered' ? checked.answer : null;

  useEffect(() => {
    if (!open) return;
    const banner: CreateNewBannerKind | null =
      answer?.kind === 'nested-project'
        ? 'nested'
        : answer?.kind === 'target-not-empty'
          ? 'nonempty'
          : null;
    if (banner === null) return;
    if (firedBanners.current.has(banner)) return;
    firedBanners.current.add(banner);
    bridge.project.recordCreateNewBannerShown(banner).catch(() => {});
  }, [open, answer, bridge]);

  const rawName = name;
  const nameRule = BRAIN_NAME_RULE.safeParse(rawName);
  const nameIssue =
    rawName.trim() !== '' && !nameRule.success ? brainNameIssue(nameRule.error.issues[0]) : null;
  const sanitized = rawName === '' ? '' : sanitizeFolderName(rawName);
  const sanitizeDiverged = rawName !== '' && sanitized !== rawName && sanitized !== '';
  const nameErased = (rawName !== '' && sanitized === '') || answer?.kind === 'invalid-args';
  const nameTaken = answer?.kind === 'target-not-empty';
  const inside = answer?.kind === 'nested-project' ? answer : null;
  const locationUnreadable = answer?.kind === 'discovery-failed';
  const checkedHere =
    checked.kind !== 'idle' &&
    checked.request.parent === location &&
    checked.request.name === sanitized;
  const locationFree =
    checkedHere && (checked.kind === 'unanswered' || checked.answer.kind === 'free');
  const targetPreview =
    location !== '' && sanitized !== '' ? joinPathPreview(location, sanitized) : '';
  const canSubmit = !busy && location !== '' && nameRule.success && !checking && locationFree;
  const submitDisabled = busy || (rawName !== '' && !canSubmit);

  async function onBrowse() {
    try {
      const pickedParent = await bridge.dialog.openFolder(
        location !== '' ? { defaultPath: location } : undefined,
      );
      if (pickedParent === null) return;
      nestedRefusal.current = null;
      setLocation(pickedParent);
      setCheckNonce((n) => n + 1);
      setSubmitError(null);
    } catch (err) {
      console.warn('[CreateBrainDialog] dialog.openFolder failed:', err);
    }
  }

  async function onSubmit(e: React.SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    e.preventDefault();
    if (busy) return;
    if (rawName.trim() === '') {
      toast.show({ title: t`Enter a brain name`, tone: 'error' });
      nameInputRef.current?.focus();
      return;
    }
    if (!canSubmit) return;
    nestedRefusal.current = null;
    setBusy(true);
    setSubmitError(null);
    try {
      await createBrain({
        parent: location,
        name: sanitized,
        initialName: nameRule.data,
        editors: [],
      });
      onOpenChange(false);
    } catch (err) {
      const refused = createBrainFailureOf(err);
      const failure = createBrainFailureText(err, (descriptor) => t(descriptor));
      if (refused.kind === 'refused' && refused.reason === 'nested-project') {
        nestedRefusal.current = { kind: 'awaiting-check', message: failure };
      } else {
        setSubmitError(failure);
        showFailureToast(failure);
      }
      setBusy(false);
    }
  }

  function onOpenChangeInternal(next: boolean) {
    if (busy) return;
    onOpenChange(next);
  }

  function onOpenInside(brain: InsideBrain) {
    onOpenChange(false);
    openBrain(brain);
  }

  const nameDescribedBy =
    nameIssue !== null || nameErased || nameTaken || sanitizeDiverged
      ? `${captionId} ${nameErrorId}`
      : captionId;

  return (
    <Dialog open={open} onOpenChange={onOpenChangeInternal}>
      <DialogContent className="sm:max-w-lg" data-testid="create-project-dialog">
        <DialogHeader>
          <DialogTitle>
            <Trans>Create new brain</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Create a new OpenKnowledge brain in the folder of your choice.</Trans>
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-6">
          <form
            id={formId}
            onSubmit={onSubmit}
            data-testid="create-project-form"
            className="space-y-6"
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor={nameInputId}>
                <Trans>Brain name</Trans>
              </Label>
              <Input
                id={nameInputId}
                ref={nameInputRef}
                value={name}
                placeholder={t`Team Wiki`}
                onChange={(e) => setName(e.target.value)}
                readOnly={busy}
                className="read-only:cursor-not-allowed read-only:bg-input/50 read-only:opacity-50 dark:read-only:bg-input/80"
                autoComplete="off"
                aria-invalid={nameIssue !== null || nameErased || nameTaken}
                aria-describedby={nameDescribedBy}
                data-testid="create-name"
              />
              {nameIssue !== null ? (
                <p id={nameErrorId} role="alert" className="text-1sm text-destructive">
                  {nameIssue}
                </p>
              ) : nameErased ? (
                <p
                  id={nameErrorId}
                  role="alert"
                  className="text-1sm text-destructive"
                  data-testid="create-name-error-erased"
                >
                  <Trans>Add at least one letter or number.</Trans>
                </p>
              ) : nameTaken ? (
                <p
                  id={nameErrorId}
                  role="alert"
                  className="text-1sm text-destructive"
                  data-testid="create-name-error-taken"
                >
                  <Trans>
                    A folder named <code className="font-mono break-all">{sanitized}</code> already
                    has files here. Pick a different name.
                  </Trans>
                </p>
              ) : sanitizeDiverged ? (
                <p
                  id={nameErrorId}
                  role="status"
                  aria-live="polite"
                  className="text-1sm text-muted-foreground"
                  data-testid="create-name-hint-diverged"
                >
                  <Trans>
                    Will be saved as <code className="font-mono break-all">{sanitized}</code>.
                  </Trans>
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-2">
              <Label>
                <Trans>Location</Trans>
              </Label>
              <div className="flex items-center gap-2">
                <div
                  className="min-w-0 flex-1 rounded-md border border-input bg-muted/50 px-2.5 py-1 text-sm text-foreground wrap-break-word"
                  data-testid="create-location-display"
                >
                  {location !== '' ? (
                    <span dir="ltr">{location}</span>
                  ) : locationResolving ? (
                    <span className="text-muted-foreground">
                      <Trans>Resolving default location</Trans>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      <Trans>No location selected. Use Browse to choose a folder.</Trans>
                    </span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0"
                  disabled={busy}
                  onClick={() => void onBrowse()}
                  data-testid="create-browse"
                >
                  <Trans>Browse</Trans>
                </Button>
              </div>
              <div role="status" aria-atomic="false" className="flex flex-col gap-2">
                <p
                  id={captionId}
                  className="text-1sm text-muted-foreground wrap-break-word"
                  data-testid="create-target-caption"
                >
                  {targetPreview !== '' ? (
                    <span>
                      <Trans>
                        Will be created at:{' '}
                        <code dir="ltr" className="font-mono break-all">
                          {targetPreview}
                        </code>
                      </Trans>
                    </span>
                  ) : null}
                </p>
                {inside === null ? null : (
                  <InsideBrainBanner
                    name={brainName(inside.brain) ?? basenamePreview(inside.folder)}
                    shown={shownBrain !== null && brainKey(inside.brain) === brainKey(shownBrain)}
                    onOpen={() => onOpenInside(inside)}
                  />
                )}
                {locationUnreadable ? (
                  <p
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                    data-testid="create-location-unreadable"
                  >
                    {t(UNREADABLE_LOCATION)}
                  </p>
                ) : null}
              </div>
            </div>

            {submitError !== null ? (
              <DialogFailureMessage>
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  data-testid="create-submit-error"
                >
                  {submitError}
                </div>
              </DialogFailureMessage>
            ) : null}
          </form>
        </DialogBody>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={busy}
            data-testid="create-cancel"
          >
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" form={formId} disabled={submitDisabled} data-testid="create-submit">
            {busy ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InsideBrainBanner({
  name,
  shown,
  onOpen,
}: {
  readonly name: string;
  readonly shown: boolean;
  readonly onOpen: () => void;
}) {
  const messageId = useId();
  return (
    <div
      aria-atomic="true"
      className="flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/5 py-2 ps-3 pe-2 text-sm text-warning"
      data-testid="create-banner-nested"
    >
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <p id={messageId} className="min-w-0 flex-1 break-words">
        {shown ? (
          <Trans>
            This location is inside {renderEntityName(name)}, the brain this window shows. Choose a
            location outside it.
          </Trans>
        ) : (
          <Trans>
            This location is inside {renderEntityName(name)}. A brain can't be made inside another
            brain.
          </Trans>
        )}
      </p>
      {shown ? null : (
        <Button
          variant="outline"
          size="sm"
          aria-describedby={messageId}
          className="shrink-0 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          onClick={onOpen}
          data-testid="create-banner-nested-open"
        >
          <Trans>
            Open <bdi>{name}</bdi>
          </Trans>
        </Button>
      )}
    </div>
  );
}
