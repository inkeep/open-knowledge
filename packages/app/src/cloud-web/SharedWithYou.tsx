import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { FileTextIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { BrainCard, BrainCardList } from '@/components/home/BrainCard';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { timeAgo } from '@/lib/time-display';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { sharedFileHref, sharedFileTarget } from './shared-file-target';
import { filesInWorkspace, type SharedFile, useSharedFiles } from './shared-files';

export function WorkspaceSharedWithYou({
  accountId,
  workspaceId,
}: {
  accountId: string;
  workspaceId: string;
}) {
  const { files } = useSharedFiles(accountId);
  return <SharedWithYou files={filesInWorkspace(files, workspaceId)} />;
}

export function SharedWithYou({ files }: { files: readonly SharedFile[] }) {
  const headingId = useId();
  if (files.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="flex w-full flex-col gap-3">
      <h2 id={headingId} className="section-label">
        <Trans>Shared with you</Trans>
      </h2>
      <BrainCardList>
        {files.map((file) => (
          <SharedFileCard key={file.id} file={file} />
        ))}
      </BrainCardList>
    </section>
  );
}

function SharedFileCard({ file }: { file: SharedFile }) {
  const { i18n } = useLingui();
  const router = useRouter();
  const [mountedAt] = useState(() => Date.now());
  const now = Math.max(useActivityClock(), mountedAt);
  const target = sharedFileTarget(file.url);
  if (target === null) return null;
  const when = timeAgo(file.sharedAt, i18n.locale, now) ?? '';
  const sharer = file.sharedBy === null ? null : renderEntityName(file.sharedBy.name);
  return (
    <BrainCard
      name={file.title}
      seed={file.id}
      icon={<FileTextIcon aria-hidden="true" />}
      title={
        <a
          href={sharedFileHref(target)}
          className="outline-none after:absolute after:inset-0"
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            void switchToBrain(router, {
              workspace: target.workspace,
              brain: target.brain,
              name: file.title,
              refreshBrains: () => undefined,
              focus: 'heading',
              hash: target.hash,
            });
          }}
        >
          {file.title}
        </a>
      }
    >
      <span className="truncate text-muted-foreground text-xs">
        {sharer === null ? (
          <Trans>Shared {when}</Trans>
        ) : (
          <Trans>
            Shared by {sharer} {when}
          </Trans>
        )}
      </span>
    </BrainCard>
  );
}
