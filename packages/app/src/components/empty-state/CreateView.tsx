import { Trans } from '@lingui/react/macro';
import { ArrowRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import { HomeBlobPeek } from '@/components/home/blob/HomeBlobPeek';
import { HomeBlobStage } from '@/components/home/blob/HomeBlobStage';
import { useHomeBlob } from '@/components/home/blob/use-home-blob';
import { Button } from '@/components/ui/base-button';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { MASCOT_VIEW_TRANSITION_NAME } from '@/lib/view-transition';

interface CreateViewProps {
  readonly onRageStreak?: () => void;
  readonly recentFiles?: ReactNode;
  readonly scenario?: 'existing-repo' | 'new-project';
}

export function CreateView({
  onRageStreak,
  recentFiles,
  scenario = 'existing-repo',
}: CreateViewProps) {
  const blob = useHomeBlob('stay-out');
  return (
    <NewTabLayout data-testid="create-view">
      <CreatePromptComposer
        scenario={scenario}
        onInputFocusChange={blob.composerFocused}
        onNoticeOnly={blob.reset}
        peek={<HomeBlobPeek blob={blob} />}
        actions={<NewFileLink />}
      />
      <div className="has-[[data-slot=recent-files]:empty]:-mb-8">
        <HomeBlobStage
          blob={blob}
          onRageStreak={onRageStreak}
          viewTransitionName={onRageStreak ? MASCOT_VIEW_TRANSITION_NAME : undefined}
        >
          <div data-slot="recent-files">{recentFiles}</div>
        </HomeBlobStage>
      </div>
    </NewTabLayout>
  );
}

export function NewFileLink() {
  return (
    <Button variant="link-muted" size="sm" onClick={() => emitCreateTopLevelFile()}>
      <Trans>
        or create a new file <ArrowRightIcon aria-hidden="true" className="size-3" />
      </Trans>
    </Button>
  );
}

export function CreateFileLink() {
  return (
    <Button
      variant="link-muted"
      size="sm"
      className="self-center"
      onClick={() => emitCreateTopLevelFile()}
    >
      <Trans>
        Create a new file <ArrowRightIcon aria-hidden="true" className="size-3" />
      </Trans>
    </Button>
  );
}
