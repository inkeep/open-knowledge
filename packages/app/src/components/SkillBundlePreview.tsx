import { skillFileLiveDocName, skillLiveDocName } from '@inkeep/openknowledge-core/constants/cc1';
import {
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
import { extractFrontmatterTags } from '@inkeep/openknowledge-core/frontmatter/tags';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillPreview as SkillPreviewData } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { estimateSkillCost } from '@inkeep/openknowledge-core/skills-catalog/skill-cost';
import { Trans, useLingui } from '@lingui/react/macro';
import { AlignLeft, Eye, Gauge, Tag, Type } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { PropertyDisplayRow } from '@/components/PropertyDisplayRow';
import { ProseFindBar } from '@/components/ProseFindBar';
import { SkillCostValue } from '@/components/SkillCostValue';
import { SkillMarkdownViewer } from '@/components/SkillMarkdownViewer';
import { SkillModeBanner } from '@/components/SkillModeBanner';
import { Skeleton } from '@/components/ui/skeleton';
import { useFindInViewer } from '@/hooks/use-find-in-viewer';
import { subscribeToSkillsChanged } from '@/lib/documents-events';
import { cacheSkillCardCost, clearSkillCardCostCache } from '@/lib/skill-card-cost';
import { skillTint } from '@/lib/skill-tint';
import {
  fetchDetectedSkillPreview,
  fetchInstalledSkillPreview,
  fetchSkillPreview,
} from '@/lib/skills-api';

const SKILL_MD = 'SKILL.md';

const previewCache = new Map<string, SkillPreviewData>();

interface SelectedFile {
  path: string;
  content: string;
  md: boolean;
}

interface Props {
  source: string;
  name: string;
  subtitle: string;
  tintKey: string;
  headerActions: ReactNode;
  headerLine: ReactNode;
  noPreviewFallback?: ReactNode;
  selectedPath?: string;
  scope?: SkillScope;
  installedScope?: SkillScope;
  detectedScope?: SkillScope;
  onPreviewMeta?: (preview: SkillPreviewData) => void;
  banner?: ReactNode;
  onBundlePathClick?: (path: string) => boolean;
}

export function SkillBundlePreview({
  source,
  name,
  subtitle,
  tintKey,
  headerActions,
  headerLine,
  noPreviewFallback,
  banner,
  selectedPath: selectedPathProp,
  scope,
  installedScope,
  detectedScope,
  onBundlePathClick,
  onPreviewMeta,
}: Props) {
  const { t } = useLingui();
  const cacheKey = `${installedScope ?? ''}::${source}::${name}`;
  const [preview, setPreview] = useState<SkillPreviewData | null>(
    () => previewCache.get(cacheKey) ?? null,
  );
  const [previewLoaded, setPreviewLoaded] = useState(() => previewCache.has(cacheKey));
  const [loadError, setLoadError] = useState<string | null>(null);
  const selectedPath = selectedPathProp ?? SKILL_MD;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { findOpen, setFindOpen } = useFindInViewer(rootRef);

  useEffect(() => {
    const key = `${installedScope ?? ''}::${source}::${name}`;
    let controller = new AbortController();
    const load = () => {
      const { signal } = controller;
      const request = installedScope
        ? fetchInstalledSkillPreview({ scope: installedScope, name }, signal)
        : detectedScope
          ? fetchDetectedSkillPreview({ scope: detectedScope, source }, signal)
          : fetchSkillPreview({ source, name }, signal);
      void request.then((res) => {
        if (signal.aborted) return;
        if (res.ok) {
          previewCache.set(key, res);
          if (!installedScope) cacheSkillCardCost(source, name, res);
          setPreview(res);
          setLoadError(null);
        } else if (installedScope) {
          setPreview(null);
          setLoadError(res.error);
        }
        setPreviewLoaded(true);
      });
    };
    if (!previewCache.has(key)) load();
    const unsub = subscribeToSkillsChanged(() => {
      previewCache.clear();
      clearSkillCardCostCache();
      if (!installedScope) return;
      controller.abort();
      controller = new AbortController();
      load();
    });
    return () => {
      controller.abort();
      unsub();
    };
  }, [installedScope, detectedScope, source, name]);

  useEffect(() => {
    if (preview) onPreviewMeta?.(preview);
  }, [preview, onPreviewMeta]);

  const desc = preview?.description;
  const tags = preview ? parseSkillTags(preview.skillMd) : [];
  const cost = preview ? estimateSkillCost(preview) : null;
  const selected: SelectedFile | null =
    selectedPath === SKILL_MD
      ? preview
        ? { path: `${preview.name} SKILL.md`, content: preview.skillMd, md: true }
        : null
      : (() => {
          const f = preview?.files?.find((x) => x.relPath === selectedPath);
          if (!f) return null;
          return {
            path: f.relPath,
            content: f.content ?? t`(binary file, not previewable)`,
            md: f.content !== null && /\.mdx?$/.test(f.relPath),
          };
        })();

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-col">
      {findOpen ? (
        <ProseFindBar containerRef={scrollRef} onClose={() => setFindOpen(false)} />
      ) : null}
      <SkillModeBanner icon={<Eye className="size-4" aria-hidden />} actions={headerActions}>
        {headerLine}
      </SkillModeBanner>

      {preview ? (
        <div
          ref={scrollRef}
          className="editor-doc-scroll min-h-0 flex-1 overflow-auto subtle-scrollbar scroll-fade-mask"
        >
          {selectedPath === SKILL_MD ? banner : null}
          {selectedPath === SKILL_MD ? (
            <div className="editor-content-aligned pt-6">
              <div className="space-y-0.5">
                <PropertyDisplayRow icon={<Type className="size-3.5" />} label={t`name`}>
                  <span className="font-mono">{name}</span>
                </PropertyDisplayRow>
                {desc ? (
                  <PropertyDisplayRow
                    icon={<AlignLeft className="size-3.5" />}
                    label={t`description`}
                  >
                    <p className="text-foreground/80">{desc}</p>
                  </PropertyDisplayRow>
                ) : null}
                <PropertyDisplayRow icon={<Tag className="size-3.5" />} label={t`tags`}>
                  {tags.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {tags.map((tg) => (
                        <span
                          key={tg}
                          className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground text-xs"
                        >
                          {tg}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-muted-foreground">
                      <Trans>Empty</Trans>
                    </span>
                  )}
                </PropertyDisplayRow>
                {cost ? (
                  <PropertyDisplayRow icon={<Gauge className="size-3.5" />} label={t`tokens`}>
                    <SkillCostValue size={cost} />
                  </PropertyDisplayRow>
                ) : null}
              </div>
            </div>
          ) : null}

          {selected?.md ? (
            <SkillMarkdownViewer
              flow
              fileName={selected.path}
              text={selected.content}
              linkBaseDocName={
                scope
                  ? skillFileLiveDocName(
                      scope,
                      name,
                      selectedPath === SKILL_MD ? 'SKILL' : selectedPath,
                    )
                  : undefined
              }
              skillPathLinkDocName={scope ? skillLiveDocName(scope, name) : undefined}
              onBundlePathClick={onBundlePathClick}
            />
          ) : selected ? (
            <div className="editor-content-aligned">
              <pre className="overflow-auto whitespace-pre-wrap break-words py-4 font-mono text-xs subtle-scrollbar scroll-fade-mask">
                {selected.content}
              </pre>
            </div>
          ) : null}
        </div>
      ) : !previewLoaded ? (
        <div className="editor-doc-scroll min-h-0 flex-1 overflow-auto subtle-scrollbar scroll-fade-mask">
          <div className="editor-content-aligned pt-6">
            <div className="space-y-3">
              <Skeleton className="h-6 w-2/3 rounded" />
              {['a', 'b', 'c', 'd', 'e'].map((id) => (
                <Skeleton key={id} className="h-4 w-11/12 rounded" />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-4">
          {installedScope && loadError ? (
            <p role="alert" className="text-muted-foreground text-sm">
              {t`Couldn't load this skill: ${loadError}`}
            </p>
          ) : (
            (noPreviewFallback ?? (
              <div
                className={`flex aspect-[2/1] w-full max-w-xl flex-col justify-end rounded-xl border border-border bg-gradient-to-br p-5 ${skillTint(tintKey)}`}
                aria-hidden
              >
                <span className="truncate font-semibold text-2xl text-foreground">{name}</span>
                <span className="truncate text-foreground text-sm">{subtitle}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function parseSkillTags(skillMd: string): string[] {
  try {
    const { frontmatter } = stripFrontmatter(skillMd);
    if (!frontmatter) return [];
    return extractFrontmatterTags(unwrapFrontmatterFences(frontmatter));
  } catch {
    return [];
  }
}
