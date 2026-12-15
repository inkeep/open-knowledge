import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { CircleAlertIcon, CloudIcon, FolderIcon, XIcon } from 'lucide-react';
import { useId } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { folderName, shownFolderPath } from './this-mac-folder-path';
import type { AccountSignInAction, OpenFolder } from './this-mac-home-inputs';

interface NoticeAction {
  readonly label: string;
  readonly run: () => void;
}

export function ThisMacArrivalNotice({
  arrival,
  homeDirectory,
  platform,
  openFolder,
  signIn,
  dismiss,
}: {
  readonly arrival: Exclude<ThisMacArrival, { kind: 'migrate-projects' }>;
  readonly homeDirectory: string | null;
  readonly platform: string;
  readonly openFolder: OpenFolder;
  readonly signIn: AccountSignInAction | undefined;
  readonly dismiss: () => void;
}) {
  const { t } = useLingui();
  const messageId = useId();
  const { folder } = arrival;
  const name = folderName(folder, platform);
  const failed = arrival.kind === 'folder-unreadable';
  const signInOffered = arrival.kind === 'folder-needs-sign-in' ? signIn : undefined;

  const icon = {
    'folder-not-a-brain': (
      <FolderIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    ),
    'folder-needs-sign-in': (
      <CloudIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    ),
    'folder-unreadable': (
      <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />
    ),
  }[arrival.kind];

  const message = {
    'folder-not-a-brain': <Trans>{renderEntityName(name)} isn't a brain on this device.</Trans>,
    'folder-needs-sign-in': (
      <Trans>{renderEntityName(name)} syncs with a cloud brain. Sign in to open it.</Trans>
    ),
    'folder-unreadable': <Trans>Couldn't read {renderEntityName(name)}.</Trans>,
  }[arrival.kind];

  const action: NoticeAction | null =
    arrival.kind === 'folder-not-a-brain'
      ? { label: t`Open folder`, run: () => openFolder({ startAt: folder }) }
      : signInOffered === undefined
        ? null
        : signInOffered.waiting
          ? { label: t`Cancel`, run: () => signInOffered.stopWaiting() }
          : { label: t`Sign in`, run: () => signInOffered.start() };

  return (
    <div
      className={
        failed
          ? 'flex items-center gap-3 rounded-lg border border-destructive/20 bg-destructive/5 py-2 ps-3.5 pe-2 text-sm'
          : 'flex items-center gap-3 rounded-lg border border-border bg-background py-2 ps-3.5 pe-2 text-sm'
      }
    >
      {icon}
      <div className="min-w-0 flex-1">
        <p id={messageId} role={failed ? 'alert' : 'status'} className="break-words">
          {message}
        </p>
        {signInOffered === undefined ? null : (
          <p role="status" className="text-muted-foreground">
            {signInOffered.browserWaiting ? t`Continue in your browser to sign in` : null}
          </p>
        )}
        <p
          dir="ltr"
          title={folder}
          className="truncate text-muted-foreground text-xs rtl:text-right"
        >
          {shownFolderPath(folder, homeDirectory)}
        </p>
      </div>
      {action === null ? null : (
        <Button
          variant="outline"
          size="sm"
          aria-describedby={messageId}
          // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and its border shows at rest too, so only an outline marks keyboard focus.
          className="shrink-0 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          onClick={() => action.run()}
        >
          {action.label}
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t`Dismiss`}
        aria-describedby={messageId}
        // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and its border shows at rest too, so only an outline marks keyboard focus.
        className="shrink-0 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
        onClick={() => dismiss()}
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}
