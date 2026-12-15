import { Trans } from '@lingui/react/macro';
import { CopyablePromptList } from '@/components/empty-state/CopyablePromptList';
import { NewFileLink } from '@/components/empty-state/CreateView';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import type { CreateScenario } from '@/components/empty-state/use-create-suggestions';

export function EmbeddedView({ scenario }: { readonly scenario: CreateScenario }) {
  return (
    <NewTabLayout description={<Trans>Copy a prompt and paste it into your agent.</Trans>}>
      <div className="flex flex-col gap-3">
        <CopyablePromptList scenario={scenario} />
        <div className="flex justify-end">
          <NewFileLink />
        </div>
      </div>
    </NewTabLayout>
  );
}
