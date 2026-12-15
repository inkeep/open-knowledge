import { useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { useCopyAction } from '@/components/copy/use-copy';
import {
  type CreateScenario,
  type CreateSuggestion,
  useCreateSuggestions,
} from '@/components/empty-state/use-create-suggestions';
import { cn } from '@/lib/utils';

interface CopyablePromptListProps {
  readonly scenario: CreateScenario;
  readonly className?: string;
}

export function CopyablePromptList({ scenario, className }: CopyablePromptListProps) {
  const suggestions = useCreateSuggestions(scenario);

  return (
    <ul
      className={cn(
        'w-full divide-y divide-border/60 overflow-hidden rounded-2xl border border-border/60 bg-card',
        className,
      )}
    >
      {suggestions.map((suggestion) => (
        <CopyablePromptRow key={suggestion.id} suggestion={suggestion} />
      ))}
    </ul>
  );
}

function CopyablePromptRow({ suggestion }: { readonly suggestion: CreateSuggestion }) {
  const { t } = useLingui();
  const promptId = useId();
  const copyPrompt = useCopyAction(suggestion.prompt, { valueId: promptId });
  const Icon = suggestion.icon;
  return (
    <li className="group flex items-start gap-3 p-3.5" data-testid={`copy-prompt-${suggestion.id}`}>
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="text-sm font-medium leading-tight text-foreground">
          {suggestion.label}
        </span>
        <span id={promptId} className="truncate text-1sm leading-relaxed text-muted-foreground">
          {suggestion.prompt}
        </span>
        <CopyFailureLine action={copyPrompt} />
      </div>
      <span className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-data-copy-state:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none">
        <CopyButton action={copyPrompt} label={t`Copy ${suggestion.label} prompt`} />
      </span>
    </li>
  );
}
