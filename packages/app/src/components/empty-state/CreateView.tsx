import { Trans } from '@lingui/react/macro';
import { ArrowRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { ComposerBlob } from '@/components/empty-state/ComposerBlob';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import { Button } from '@/components/ui/base-button';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';

interface CreateViewProps {
  readonly onRageStreak?: () => void;
  readonly recentFiles?: ReactNode;
}

export function CreateView({ onRageStreak, recentFiles }: CreateViewProps) {
  return (
    <NewTabLayout data-testid="create-view">
      <CreatePromptComposer
        scenario="existing-repo"
        peek={<ComposerBlob onRageStreak={onRageStreak} />}
        actions={<NewFileLink />}
      />
      {recentFiles}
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
