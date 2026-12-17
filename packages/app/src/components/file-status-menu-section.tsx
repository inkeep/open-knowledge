import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans as LocalizedTrans } from '@lingui/react';
import { useLingui } from '@lingui/react/macro';
import { CloudOff, FolderOpen, RefreshCw, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { EntityName } from '@/components/entity-name';
import { fileStatusCopy, type ReportableFileStatus } from '@/components/file-status-copy';
import { keepsCloudCopy } from '@/components/file-tree-pending-uploads';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/base-dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import {
  daemonFileActions,
  fileRetryLabel,
  removeDaemonUpload,
  retryDaemonUpload,
  revealDaemonUpload,
} from '@/lib/daemon-upload-actions';
import { fileStatusMark } from '@/lib/file-status';
import { useUploadLimits } from '@/lib/upload-limits-store';

export function FileStatusMenuSection({
  state,
  fileName,
  daemon,
  revealLabel,
  close,
}: {
  state: ReportableFileStatus;
  fileName: string;
  daemon: CloudAssetStatusEntry | undefined;
  revealLabel: string;
  close(): void;
}) {
  const { t } = useLingui();
  const limits = useUploadLimits();
  const { title, sentence } = fileStatusCopy(state, limits);
  const mark = fileStatusMark(state.kind);
  const id = useId();
  const reason =
    daemon?.kind === 'status' && daemon.status.kind === 'held' ? daemon.status.reason : null;
  const actions =
    daemon && state.kind !== 'not-saved'
      ? daemonFileActions(daemon.root, reason, keepsCloudCopy(daemon))
      : [];
  const items = [
    { key: 'retry', label: fileRetryLabel(reason), run: retryDaemonUpload, Icon: RefreshCw },
    { key: 'reveal', label: revealLabel, run: revealDaemonUpload, Icon: FolderOpen },
    { key: 'remove', label: t`Remove`, run: removeDaemonUpload, Icon: Trash2 },
  ] as const;
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-2 text-foreground">
          {mark === 'offline' && (
            <CloudOff aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {mark === 'spinner' && (
            <Spinner aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {(mark === 'red' || mark === 'gray') && (
            <span
              aria-hidden="true"
              className="grid size-3.5 shrink-0 place-items-center"
              data-ok-status-mark={mark}
            >
              <span />
            </span>
          )}
          <span className="min-w-0 wrap-anywhere">
            <LocalizedTrans
              id={title.id}
              message={title.message}
              values={{ name: <EntityName>{fileName}</EntityName> }}
            />
          </span>
        </DropdownMenuLabel>
        {sentence && (
          <p className="max-w-72 px-1.5 pb-1 text-xs text-muted-foreground" id={id}>
            {sentence}
          </p>
        )}
        {daemon &&
          items
            .filter((item) => actions.includes(item.key))
            .map(({ key, label, run, Icon }, index) => (
              <DropdownMenuItem
                key={key}
                aria-describedby={index === 0 && sentence ? id : undefined}
                variant={key === 'remove' ? 'destructive' : 'default'}
                onClick={() => {
                  close();
                  void run(daemon.relPath);
                }}
              >
                <Icon aria-hidden="true" />
                {label}
              </DropdownMenuItem>
            ))}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}
