import { Trans as LocalizedTrans, useLingui } from '@lingui/react';
import { renderEntityName } from '@/components/entity-name';
import {
  fileStatusCopy,
  fileStatusIconKind,
  type ReportableFileStatus,
} from '@/components/file-status-copy';
import {
  NoticeActions,
  NoticeCard,
  NoticeDescription,
  NoticeIcon,
  NoticeTitle,
} from '@/components/notice-card';
import { heldFileRecoveryActions } from '@/lib/daemon-upload-actions';
import type { FileStatus } from '@/lib/file-status';
import { useUploadLimits } from '@/lib/upload-limits-store';

function RecoveryActions({ state }: { state: Extract<FileStatus, { kind: 'failed' }> }) {
  const { i18n } = useLingui();
  const { reveal, retry } = heldFileRecoveryActions(state, i18n);
  if (!retry) return reveal && <NoticeActions main={reveal} />;
  return <NoticeActions main={retry} others={reveal && [reveal]} />;
}

export function FileStatusCard({
  state,
  fileName,
  titleId,
}: {
  state: ReportableFileStatus;
  fileName: string;
  titleId?: string;
}) {
  const limits = useUploadLimits();
  const { title, sentence } = fileStatusCopy(state, limits);
  return (
    <NoticeCard className="gap-y-1 rounded-none border-0 p-0 shadow-none">
      <NoticeIcon kind={fileStatusIconKind(state.kind)} />
      <NoticeTitle id={titleId}>
        <LocalizedTrans
          id={title.id}
          message={title.message}
          values={{ name: renderEntityName(fileName) }}
        />
      </NoticeTitle>
      {sentence && <NoticeDescription>{sentence}</NoticeDescription>}
      {state.kind === 'failed' && <RecoveryActions state={state} />}
    </NoticeCard>
  );
}
