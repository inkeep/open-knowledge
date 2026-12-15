import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillSearchResult } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Search } from 'lucide-react';
import { type ComponentProps, useEffect, useState } from 'react';
import { SkillDirectoryGrid } from '@/components/SkillDirectoryGrid';
import { Button } from '@/components/ui/base-button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { useOpenKnowledgeSkills } from '@/hooks/use-openknowledge-skills';
import { usePopularSkills } from '@/hooks/use-popular-skills';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { searchSkills } from '@/lib/skills-api';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';

const TOPICS: ReadonlyArray<{ label: ReturnType<typeof msg>; query: string }> = [
  { label: msg`Design`, query: 'design' },
  { label: msg`Git & PRs`, query: 'git' },
  { label: msg`Testing`, query: 'test' },
  { label: msg`Agents`, query: 'agent' },
  { label: msg`React`, query: 'react' },
  { label: msg`Docs`, query: 'docs' },
  { label: msg`Refactoring`, query: 'refactor' },
  { label: msg`Data`, query: 'data' },
  { label: msg`DevOps`, query: 'devops' },
  { label: msg`Security`, query: 'security' },
];

export function ExploreSkills({
  scope,
  onNavigate,
}: {
  scope?: SkillScope;
  onNavigate?: () => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SkillSearchResult[]>([]);
  const [degraded, setDegraded] = useState(false);
  const [state, setState] = useState<'idle' | 'searching' | 'error'>('idle');
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [retryGeneration, setRetryGeneration] = useState(0);
  useCloudOfflineRetry(offlineError, () => setRetryGeneration((generation) => generation + 1));
  const [sortBy, setSortBy] = useState<'relevance' | 'installs'>('installs');
  const [showOurs, setShowOurs] = useState(false);
  const {
    skills: popular,
    isPending: popularPending,
    failed: popularFailed,
    retry: retryPopular,
  } = usePopularSkills();
  const {
    skills: ours,
    isPending: oursPending,
    failed: oursFailed,
  } = useOpenKnowledgeSkills(showOurs);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryGeneration restarts the load after a connectivity retry.
  useEffect(() => {
    setOfflineError(null);
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setState('idle');
      return;
    }
    let cancelled = false;
    setState('searching');
    const timer = setTimeout(() => {
      void searchSkills(q).then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setOfflineError(isCloudNetworkError(res.error) ? res.error : null);
          setState('error');
          setResults([]);
          setDegraded(false);
          return;
        }
        setResults(res.items);
        setDegraded(res.degraded);
        setState('idle');
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, retryGeneration]);

  const q = query.trim();
  const sortChoices = [
    { value: 'relevance', label: t`Relevance` },
    { value: 'installs', label: t`Most installed` },
  ];

  const shown =
    sortBy === 'installs'
      ? [...results].sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1))
      : results;

  const grid = (props: Omit<ComponentProps<typeof SkillDirectoryGrid>, 'scope' | 'onNavigate'>) => (
    <SkillDirectoryGrid scope={scope} onNavigate={onNavigate} {...props} />
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <InputGroup className="h-9 flex-1">
          <InputGroupAddon align="inline-start">
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShowOurs(false);
            }}
            placeholder={t`Search skills`}
            aria-label={t`Search skills`}
          />
        </InputGroup>
        {q.length >= 2 && state === 'idle' && results.length > 0 ? (
          <Select
            value={sortBy}
            items={sortChoices}
            onValueChange={(next) => {
              if (next !== null) setSortBy(next);
            }}
          >
            <SelectTrigger className="h-9! w-40 shrink-0" aria-label={t`Sort skills`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectGroup>
                <SelectLabel>{t`Sort by`}</SelectLabel>
                {sortChoices.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        ) : null}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a filter-chip row is a
          button cluster, not a form-control set; <fieldset>/<legend> would impose
          form chrome. role="group" on a div is the shape the rest of the app uses. */}
      <div
        role="group"
        aria-label={t`Filter skills`}
        className="flex shrink-0 gap-2 overflow-x-auto scroll-fade-mask-x [scrollbar-width:none]"
      >
        <Button
          variant={showOurs ? 'secondary' : 'outline'}
          size="sm"
          aria-pressed={showOurs}
          className="h-6 shrink-0 rounded-full data-[active=true]:border-foreground/30"
          data-active={showOurs}
          onClick={() => {
            setShowOurs((on) => !on);
            setQuery('');
          }}
        >
          <Trans>OpenKnowledge</Trans>
        </Button>
        {TOPICS.map((topic) => {
          const tokens = query.trim().split(/\s+/).filter(Boolean);
          const active = tokens.includes(topic.query);
          return (
            <Button
              key={topic.query}
              variant={active ? 'secondary' : 'outline'}
              size="sm"
              aria-pressed={active}
              className="h-6 shrink-0 rounded-full data-[active=true]:border-foreground/30"
              data-active={active}
              onClick={() => {
                setShowOurs(false);
                setQuery(
                  (active
                    ? tokens.filter((x) => x !== topic.query)
                    : [...tokens, topic.query]
                  ).join(' '),
                );
              }}
            >
              {t(topic.label)}
            </Button>
          );
        })}
      </div>
      {degraded && q.length >= 2 ? (
        <p className="text-[11px] text-muted-foreground">
          <Trans>skills.sh is unavailable; showing GitHub results (no install ranking).</Trans>
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto subtle-scrollbar scroll-fade-mask">
        {showOurs ? (
          oursFailed ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Couldn't load the OpenKnowledge skills. Try again.</Trans>
            </p>
          ) : (
            grid({
              results: ours,
              pending: oursPending,
              label: <Trans>OpenKnowledge</Trans>,
              loadingLabel: t`Loading OpenKnowledge skills`,
              testId: 'skills-openknowledge',
            })
          )
        ) : q.length < 2 ? (
          popularFailed ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <Trans>Couldn't load popular skills.</Trans>
              <Button type="button" size="sm" variant="outline" onClick={retryPopular}>
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : popularPending || popular.length > 0 ? (
            grid({
              results: popular,
              pending: popularPending,
              label: <Trans>Popular</Trans>,
              loadingLabel: t`Loading popular skills`,
            })
          ) : (
            <p className="text-sm text-muted-foreground">
              <Trans>No skills found.</Trans>
            </p>
          )
        ) : state === 'error' ? (
          <p className="text-sm text-destructive">
            {offlineError ?? <Trans>Search failed. Try again.</Trans>}
          </p>
        ) : state === 'idle' && results.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <Trans>No skills found.</Trans>
          </p>
        ) : (
          grid({
            results: shown,
            pending: state === 'searching',
            loadingLabel: t`Searching`,
          })
        )}
      </div>
      <p className="-mb-3.5 shrink-0 text-center text-[11px] text-muted-foreground/80">
        <Trans>
          Skill discovery powered by{' '}
          <a
            href="https://skills.sh"
            target="_blank"
            rel="noreferrer"
            className="underline hover:text-foreground"
          >
            skills.sh
          </a>
        </Trans>
      </p>
    </div>
  );
}
