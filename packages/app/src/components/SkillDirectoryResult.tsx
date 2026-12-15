import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import type { SkillCostTiers } from '@inkeep/openknowledge-core/skills-catalog/skill-cost';
import { Trans, useLingui } from '@lingui/react/macro';
import { Globe, Package } from 'lucide-react';
import { useState } from 'react';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { formatSkillTokens } from '@/components/SkillCostValue';
import { SkillDirectoryCard } from '@/components/SkillDirectoryCard';
import { Badge } from '@/components/ui/base-badge';
import { formatInstalls } from '@/lib/format-installs';
import { peekSkillCardCost } from '@/lib/skill-card-cost';
import { useSkillScopeLabels } from '@/lib/skill-scope';

function PublisherAvatar({ login }: { login: string | null }) {
  const [ok, setOk] = useState(true);
  if (login && ok) {
    return (
      <img
        src={`https://github.com/${encodeURIComponent(login)}.png?size=96`}
        alt=""
        loading="lazy"
        className="size-10 rounded border border-border bg-background object-cover"
        onError={() => setOk(false)}
      />
    );
  }
  return (
    <div className="flex size-10 items-center justify-center rounded border border-border bg-muted text-muted-foreground">
      <Package className="size-5" aria-hidden />
    </div>
  );
}

export function SkillDirectoryResult({
  result,
  addedScopes,
  onOpen,
}: {
  readonly result: SkillSearchResult;
  readonly addedScopes: readonly SkillScope[];
  readonly onOpen: () => void;
}) {
  const { i18n } = useLingui();
  const scopeLabels = useSkillScopeLabels();
  const [cost, setCost] = useState<SkillCostTiers | null>(
    () => peekSkillCardCost(result.source, result.name) ?? null,
  );
  const onHover = () => {
    setCost(peekSkillCardCost(result.source, result.name) ?? null);
  };

  return (
    <SkillDirectoryCard
      name={result.name}
      description={result.description}
      onOpen={onOpen}
      onHover={onHover}
      leading={<PublisherAvatar login={result.publisher} />}
      action={
        addedScopes.length > 0 ? (
          <Badge variant="primary" className="gap-1">
            {addedScopes.map((scope) => {
              const Icon = scope === 'project' ? BrainIcon : Globe;
              return <Icon key={scope} role="img" aria-label={scopeLabels[scope]} />;
            })}
            <Trans>Added</Trans>
          </Badge>
        ) : null
      }
      meta={
        <div className="mt-0.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <span className="truncate">{result.publisher ?? result.source}</span>
          {result.publisher === 'openknowledge' || result.publisher === 'inkeep' ? (
            <Badge variant="secondary" className="h-4 px-1 text-[10px] uppercase tracking-wide">
              <Trans>By OpenKnowledge</Trans>
            </Badge>
          ) : null}
          {result.installs != null ? (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">
                <span aria-hidden="true">↓ </span>
                <span className="sr-only">
                  <Trans>installs:</Trans>{' '}
                </span>
                {formatInstalls(result.installs, i18n.locale)}
              </span>
            </>
          ) : null}
          {cost ? (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0 whitespace-nowrap" data-testid="skill-card-always-on">
                {formatSkillTokens(cost.alwaysOn)}{' '}
                <Trans comment="Suffix on a skill directory card's context-cost figure — the always-loaded description tier">
                  description tokens
                </Trans>
              </span>
            </>
          ) : null}
        </div>
      }
    />
  );
}
