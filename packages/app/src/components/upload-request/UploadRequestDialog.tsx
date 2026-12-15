import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { UploadRequestPage } from '@inkeep/openknowledge-core/uploads';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { CircleAlert, CircleCheck, Upload } from 'lucide-react';
import {
  type ClipboardEvent,
  type DragEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import {
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  Dialog as DialogRoot,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Progress } from '@/components/ui/base-progress';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  type CloudUploadHandle,
  cloudUploadClient,
  cloudUploadQueue,
  useCloudUploadJob,
} from '@/editor/image-upload/cloud-upload-queue';
import { uploadFailureText } from '@/editor/image-upload/upload-refusal-copy';
import { useBrowserBrainName } from '@/lib/brain-capabilities';
import { openFilePicker } from '@/lib/file-picker';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import {
  enqueueUploadRequestAttempt,
  landedForUploadRequest,
  type UploadRequestLanded,
} from './upload-request-attempt';

type UploadRequestView =
  | { readonly kind: 'checking'; readonly queued?: File }
  | { readonly kind: 'ready'; readonly forRequest: boolean; readonly failure?: string }
  | {
      readonly kind: 'uploading';
      readonly forRequest: boolean;
      readonly fileName: string;
      readonly handle: CloudUploadHandle;
    }
  | { readonly kind: 'import-saved'; readonly failure: string }
  | { readonly kind: 'landed'; readonly path: string; readonly unsent?: string };

export function UploadRequestDialog({
  page,
  onClose,
}: {
  page: UploadRequestPage | undefined;
  onClose: () => void;
}) {
  if (page === undefined) return <IncompleteLinkDialog onClose={onClose} />;
  return <UploadRequestPageDialog page={page} onClose={onClose} />;
}

function IncompleteLinkDialog({ onClose }: { onClose: () => void }) {
  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent data-testid="upload-request-dialog" data-view="incomplete">
        <DialogHeader>
          <DialogTitle>
            <Trans>This upload link is incomplete</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Ask for a new link and open it again.</Trans>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={onClose}>
            <Trans>Close</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}

function UploadRequestPageDialog({
  page,
  onClose,
}: {
  page: UploadRequestPage;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const shownBrainName = useShownBrainName();
  const brainName = useBrowserBrainName() ?? shownBrainName;
  const [view, setView] = useState<UploadRequestView>({ kind: 'checking' });
  useFailureToast('failure' in view ? (view.failure ?? null) : null);
  const [name, setName] = useState(page.name ?? '');
  const [dragging, setDragging] = useState(false);
  const attemptsStarted = useRef(0);
  const queuedFile = useRef<File | undefined>(undefined);
  const requestId = page.requestId;

  function startAttempt(file: File, forRequest: boolean) {
    attemptsStarted.current += 1;
    const handle = enqueueUploadRequestAttempt(cloudUploadQueue(), file, {
      page,
      name,
      forRequest,
    });
    setView({
      kind: 'uploading',
      forRequest,
      fileName: escapeNameForDisplay(name.trim() || file.name),
      handle,
    });
    void handle.settled.then((result) => {
      if (result.kind === 'done')
        setView({ kind: 'landed', path: escapeNameForDisplay(result.path) });
      else if (result.kind === 'failed' && result.failure.kind === 'import-saved')
        setView({
          kind: 'import-saved',
          failure: forRequest
            ? t`The file was saved. Check the brain and the upload request before uploading again.`
            : uploadFailureText(result.copy),
        });
      else if (result.kind === 'failed')
        setView({ kind: 'ready', forRequest, failure: uploadFailureText(result.copy) });
      else setView({ kind: 'ready', forRequest });
    });
  }

  const settleChecking = useEffectEvent((landed: UploadRequestLanded | undefined) => {
    const queued = queuedFile.current;
    queuedFile.current = undefined;
    if (landed !== undefined)
      setView({
        kind: 'landed',
        path: escapeNameForDisplay(landed.path),
        ...(queued === undefined ? {} : { unsent: escapeNameForDisplay(queued.name) }),
      });
    else if (queued !== undefined) startAttempt(queued, true);
    else setView({ kind: 'ready', forRequest: true });
  });

  useEffect(() => {
    let live = true;
    void landedForUploadRequest(cloudUploadClient, requestId).then((landed) => {
      if (live) settleChecking(landed);
    });
    return () => {
      live = false;
    };
  }, [requestId]);

  function chooseFile() {
    if (view.kind !== 'ready') return;
    const forRequest = view.forRequest;
    const startedBeforePicking = attemptsStarted.current;
    openFilePicker({
      multiple: false,
      onFiles: ([file]) => {
        if (file === undefined || attemptsStarted.current !== startedBeforePicking) return;
        startAttempt(file, forRequest);
      },
    });
  }

  function dropFile(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const [file] = event.dataTransfer.files;
    if (file === undefined) return;
    takeFile(file);
  }

  function pasteFile(event: ClipboardEvent<HTMLDivElement>) {
    const [file] = event.clipboardData.files;
    if (file === undefined) return;
    if (
      event.target instanceof HTMLInputElement &&
      event.clipboardData.getData('text/plain') !== ''
    )
      return;
    event.preventDefault();
    takeFile(file);
  }

  function takeFile(file: File) {
    if (view.kind === 'checking') {
      queuedFile.current = file;
      setView({ kind: 'checking', queued: file });
      return;
    }
    if (view.kind === 'ready') startAttempt(file, view.forRequest);
  }

  function offerUnrelatedUpload() {
    setName('');
    setView({ kind: 'ready', forRequest: false });
  }

  function close() {
    if (view.kind === 'uploading') view.handle.cancel();
    onClose();
  }

  const folder = page.folder ?? '';
  const title = brainName
    ? renderLocalizedMessage(msg({ message: 'Add a file to {brainName}' }), {
        brainName: renderEntityName(brainName),
      })
    : t`Add a file`;
  const client = page.client;
  const asked = client ? t`${client} asked for a file.` : t`An agent asked for a file.`;
  const queuedName =
    view.kind === 'checking' && view.queued !== undefined
      ? escapeNameForDisplay(view.queued.name)
      : undefined;
  let announcement = '';
  if (view.kind === 'uploading') {
    const fileName = view.fileName;
    announcement = t`Uploading ${fileName}`;
  } else if (queuedName !== undefined) {
    const fileName = queuedName;
    announcement = t`${fileName} will upload as soon as this page is ready.`;
  } else if (view.kind === 'landed') announcement = t`Done. You can return to your chat.`;

  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        data-testid="upload-request-dialog"
        data-view={view.kind}
        onPaste={pasteFile}
      >
        <p className="sr-only" role="status">
          {announcement}
        </p>
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{asked}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-w-0 flex-col gap-4">
          {view.kind === 'landed' ? (
            <LandedFile path={view.path} unsent={view.unsent} />
          ) : view.kind === 'import-saved' ? (
            <UploadFailure message={view.failure} />
          ) : (
            <>
              <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">
                  <Trans>Folder</Trans>
                </dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  {folder === '' ? <Trans>Top of the brain</Trans> : folder}
                </dd>
              </dl>
              <Field>
                <FieldLabel htmlFor="upload-request-name">
                  <Trans>File name</Trans>
                </FieldLabel>
                <Input
                  id="upload-request-name"
                  value={name}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={view.kind !== 'ready'}
                  aria-describedby="upload-request-name-hint"
                  onChange={(event) => setName(event.target.value)}
                />
                <FieldDescription id="upload-request-name-hint">
                  <Trans>Leave blank to keep the file’s own name.</Trans>
                </FieldDescription>
              </Field>
              {view.kind === 'uploading' ? (
                <UploadProgress view={view} />
              ) : (
                <>
                  {queuedName !== undefined ? <QueuedFile fileName={queuedName} /> : null}
                  {view.kind === 'ready' && view.failure !== undefined ? (
                    <UploadFailure message={view.failure} />
                  ) : null}
                  <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- file drop target only; keyboard and touch users choose the file with the button inside it.
                    data-testid="upload-request-drop-zone"
                    data-dragging={dragging ? '' : undefined}
                    className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border px-4 py-6 text-center data-dragging:border-primary data-dragging:bg-muted"
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={dropFile}
                  >
                    <Upload aria-hidden="true" className="size-5 text-muted-foreground" />
                    <p className="text-muted-foreground">
                      <Trans>Drop or paste one file here, or</Trans>
                    </p>
                    <Button
                      onClick={chooseFile}
                      disabled={view.kind !== 'ready' && view.kind !== 'checking'}
                      aria-disabled={view.kind === 'checking' || undefined}
                      className="aria-disabled:opacity-50"
                    >
                      <Trans>Choose a file</Trans>
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {view.kind === 'landed' ? (
            <Button variant="outline" onClick={offerUnrelatedUpload}>
              <Trans>Add a different file</Trans>
            </Button>
          ) : null}
          {view.kind === 'uploading' ? (
            <Button variant="outline" onClick={() => view.handle.cancel()}>
              <Trans>Cancel upload</Trans>
            </Button>
          ) : (
            <Button variant={view.kind === 'landed' ? 'default' : 'outline'} onClick={close}>
              <Trans>Close</Trans>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}

function UploadFailure({ message }: { message: string }) {
  return (
    <DialogFailureMessage>
      <Alert variant="destructive" data-testid="upload-request-failure">
        <CircleAlert aria-hidden="true" />
        <AlertDescription className="[overflow-wrap:anywhere]">{message}</AlertDescription>
      </Alert>
    </DialogFailureMessage>
  );
}

function QueuedFile({ fileName: name }: { fileName: string }) {
  const fileName = renderEntityName(name);
  return (
    <p
      data-testid="upload-request-queued"
      className="[overflow-wrap:anywhere] text-muted-foreground"
    >
      <Trans>{fileName} will upload as soon as this page is ready.</Trans>
    </p>
  );
}

function LandedFile({ path, unsent }: { path: string; unsent: string | undefined }) {
  return (
    <div data-testid="upload-request-landed" className="flex min-w-0 items-start gap-3">
      <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-medium">
          <Trans>Done. You can return to your chat.</Trans>
        </p>
        <code className="[overflow-wrap:anywhere] text-muted-foreground">{path}</code>
        {unsent === undefined ? null : (
          <p data-testid="upload-request-unsent" className="[overflow-wrap:anywhere]">
            <Trans>
              This request already has its file, so {unsent} was not uploaded. Choose Add a
              different file to upload it anyway.
            </Trans>
          </p>
        )}
      </div>
    </div>
  );
}

function UploadProgress({ view }: { view: Extract<UploadRequestView, { kind: 'uploading' }> }) {
  const { t } = useLingui();
  const job = useCloudUploadJob(view.handle.id);
  const phase = job?.phase;
  const percent =
    phase?.kind === 'uploading'
      ? phase.totalBytes === 0
        ? 0
        : Math.round((phase.bytesSent / phase.totalBytes) * 100)
      : phase?.kind === 'completing' || phase?.kind === 'done'
        ? 100
        : null;
  const fileName = renderEntityName(view.fileName);
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="upload-request-progress">
      <p className="[overflow-wrap:anywhere]">
        <Trans>Uploading {fileName}</Trans>
      </p>
      <Progress value={percent} indeterminateFillPercent={10} aria-label={t`Upload progress`} />
    </div>
  );
}
