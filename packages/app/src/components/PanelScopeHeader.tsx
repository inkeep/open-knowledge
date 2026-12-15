import { Trans, useLingui } from '@lingui/react/macro';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/base-toggle-group';

export type PanelScope = 'doc' | 'project';

function isPanelScope(value: unknown): value is PanelScope {
  return value === 'doc' || value === 'project';
}

export function PanelScopeHeader({
  scope,
  onScopeChange,
  brainLabel,
}: {
  scope: PanelScope;
  onScopeChange: (scope: PanelScope) => void;
  brainLabel?: string;
}) {
  const { t } = useLingui();
  return (
    <div className="shrink-0 px-4 pb-2">
      <ToggleGroup
        variant="segmented"
        size="sm"
        spacing={1}
        value={[scope]}
        onValueChange={([value]) => {
          if (isPanelScope(value)) onScopeChange(value);
        }}
        aria-label={t`Scope`}
        className="w-full rounded-md bg-muted p-0.5 dark:bg-background"
      >
        <ToggleGroupItem value="doc" className="flex-1" data-testid="panel-scope-doc">
          <Trans>This doc</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="project" className="flex-1" data-testid="panel-scope-project">
          {brainLabel ?? <Trans>This brain</Trans>}
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}
