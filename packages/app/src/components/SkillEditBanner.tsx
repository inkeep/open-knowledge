import { Trans } from '@lingui/react/macro';
import { SquarePen } from 'lucide-react';
import { EntityName } from '@/components/entity-name';
import { SkillModeBanner } from '@/components/SkillModeBanner';
import { skillDisplayName } from '@/lib/skill-scope';

export function SkillEditBanner({ name }: { name: string }) {
  const boldName = <EntityName>{skillDisplayName(name)}</EntityName>;
  return (
    <SkillModeBanner icon={<SquarePen className="size-4" aria-hidden />}>
      <Trans>Editing {boldName} in place. Changes save straight to your editor's copy.</Trans>
    </SkillModeBanner>
  );
}
