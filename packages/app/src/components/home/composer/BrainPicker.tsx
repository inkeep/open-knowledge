import { Trans, useLingui } from '@lingui/react/macro';
import { ComposerSettingsTrigger } from '@/components/ComposerSettingsTrigger';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';

export interface PickableBrain {
  readonly id: string;
  readonly name: string;
}

const NO_BRAIN = '';

export function BrainPicker({
  brains,
  chosen,
  onChoose,
}: {
  brains: readonly PickableBrain[];
  chosen: PickableBrain | null;
  onChoose: (id: string | null) => void;
}) {
  const { t } = useLingui();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <ComposerSettingsTrigger
            label={chosen === null ? t`Choose a brain` : t`Brain: ${chosen.name}`}
            testId="home-brain-picker"
            className="min-w-0 max-w-64 shrink gap-1.5"
          />
        }
      >
        <span className="min-w-0 truncate">
          {chosen === null ? t`Choose a brain` : chosen.name}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <Trans>Ask in</Trans>
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={chosen?.id ?? NO_BRAIN}
            onValueChange={(value) => {
              const id = String(value);
              onChoose(id === NO_BRAIN ? null : id);
            }}
          >
            {brains.map((brain) => (
              <DropdownMenuRadioItem key={brain.id} value={brain.id} closeOnClick>
                <span className="truncate">{brain.name}</span>
              </DropdownMenuRadioItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuRadioItem value={NO_BRAIN} closeOnClick>
              <span className="text-muted-foreground">
                <Trans context="no brain chosen">None</Trans>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
