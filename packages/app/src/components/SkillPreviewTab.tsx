import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type {
  PluginBundleMetadata,
  PluginSourceMetadata,
  SkillDetail,
} from '@inkeep/openknowledge-core/skills-catalog/schema';
import { skillsShSkillLinks } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { Trans } from '@lingui/react/macro';
import { ArrowUpRightIcon, Globe } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { EntityName, renderFilePath } from '@/components/entity-name';
import { requestFilesSectionReveal } from '@/components/files-section-reveal-store';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { SkillBundlePreview } from '@/components/SkillBundlePreview';
import { SkillDeleteDialog } from '@/components/SkillDeleteDialog';
import { SkillEditorActions } from '@/components/SkillEditorActions';
import { SkillPluginBundleBanner } from '@/components/SkillPluginBundleBanner';
import type { SkillBundleDisclosure } from '@/components/SkillPluginBundleDialog';
import { requestSkillsDockOpen } from '@/components/skills-dock-expanded-store';
import { Badge } from '@/components/ui/base-badge';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentContext } from '@/editor/DocumentContext';
import { findLocalSkillPreviewTabId } from '@/editor/editor-tabs';
import {
  type ExploreAddState,
  type ExplorePreviewAdd,
  useExplorePreviewAdd,
} from '@/hooks/use-explore-preview-add';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { useSkillOrigin } from '@/hooks/use-skill-origin';
import { useSkills } from '@/hooks/use-skills';
import { pushRoute } from '@/lib/app-route';
import { useAddableSkillScopes } from '@/lib/device-skills';
import { hashFromSkillFile, hashFromSkillPreview, type SkillPreviewFlavor } from '@/lib/doc-hash';
import { skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import { openManagedArtifactTab } from '@/lib/open-managed-artifact-tab';
import { useSkillScopeLabels } from '@/lib/skill-scope';
import { discoverSkillsInSource, fetchSkillDetail } from '@/lib/skills-api';
import { cn } from '@/lib/utils';

interface Props {
  flavor: SkillPreviewFlavor;
  source: string;
  name: string;
  subtitle: string;
  level?: SkillScope;
  path?: string;
}

const SKILL_MD = 'SKILL.md';
const HEADER_LINK_CLASS = cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'px-2');

export function BuiltinHeaderActions({ scope, name }: { scope: SkillScope; name: string }) {
  const { origin, github } = useSkillOrigin({ scope, name });
  const install = <SkillEditorActions scope={scope} name={name} showNewFile={false} />;
  if (!origin) return <div className="flex gap-1">{install}</div>;
  return (
    <div className="flex items-center gap-1">
      {github ? (
        <a href={github} target="_blank" rel="noreferrer" className={HEADER_LINK_CLASS}>
          <Trans>Source</Trans>
          <ArrowUpRightIcon className="h-3.5 w-3.5" />
        </a>
      ) : null}
      {install}
    </div>
  );
}

function StoreBuiltinHeaderActions({ scope, name }: { scope: SkillScope; name: string }) {
  const { openTabs, closeTabs } = useDocumentContext();
  const skills = useSkills();
  const [removing, setRemoving] = useState<SkillsListEntry | null>(null);
  const entry =
    skills.status === 'ready'
      ? skills.data.find((sk) => sk.scope === scope && sk.name === name)
      : undefined;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={entry === undefined}
        onClick={() => setRemoving(entry ?? null)}
      >
        <Trans>Remove</Trans>
      </Button>
      <SkillDeleteDialog
        skill={removing}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        onDeleted={() => {
          setRemoving(null);
          const preview = findLocalSkillPreviewTabId(openTabs, 'builtin', name, '', scope);
          if (preview !== null) closeTabs([preview], { force: true });
        }}
      />
    </>
  );
}

export function SkillPreviewTab({ flavor, source, name, subtitle, level, path }: Props) {
  const selectedPath = path ?? SKILL_MD;
  const scopeLabels = useSkillScopeLabels();
  const openSkill = useOpenSkill();
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [imageOk, setImageOk] = useState(true);

  useEffect(() => {
    if (flavor !== 'explore') return;
    let cancelled = false;
    void fetchSkillDetail({ source, name }).then((res) => {
      if (cancelled) return;
      if (res.ok) setDetail(res);
    });
    return () => {
      cancelled = true;
    };
  }, [flavor, source, name]);

  const [pluginInfo, setPluginInfo] = useState<PluginSourceMetadata | null>(null);
  const [pluginBundle, setPluginBundle] = useState<PluginBundleMetadata | null>(null);
  const marketplaceLinks = flavor === 'explore' ? skillsShSkillLinks(source, name) : null;
  const sourceUrl =
    flavor === 'explore'
      ? (detail?.sourceUrl ?? marketplaceLinks?.sourceUrl)
      : pluginInfo?.repositoryUrl;
  const sourceKind = detail?.sourceKind ?? marketplaceLinks?.sourceKind;
  const [siteSiblings, setSiteSiblings] = useState<readonly string[] | null>(null);
  useEffect(() => {
    setSiteSiblings(null);
    if (flavor !== 'explore' || sourceKind !== 'site') return;
    const ctrl = new AbortController();
    void discoverSkillsInSource(source, ctrl.signal).then((res) => {
      if (ctrl.signal.aborted || !res.ok) return;
      setSiteSiblings(res.skills.map((s) => s.name));
    });
    return () => ctrl.abort();
  }, [flavor, sourceKind, source]);
  const bundleDisclosure: SkillBundleDisclosure | null = pluginBundle
    ? {
        plugin: pluginBundle.plugin,
        names: pluginBundle.bundledSkills,
        capabilities: pluginBundle.capabilities,
        ...(pluginBundle.repositoryUrl ? { repositoryUrl: pluginBundle.repositoryUrl } : {}),
      }
    : siteSiblings
      ? { plugin: null, names: siteSiblings }
      : null;
  const detected = flavor === 'detected';
  const builtin = flavor === 'builtin';
  const linked = flavor === 'linked';
  const foreign = flavor === 'foreign';
  const targetScope: SkillScope = level ?? 'project';
  const storeCopy = builtin && targetScope === 'project';
  const previewAdd = useExplorePreviewAdd({ source, name });
  const addScopes = useAddableSkillScopes();
  const allSkills = useSkills();
  const linkedEntry =
    linked && allSkills.status === 'ready'
      ? allSkills.data.find((sk) => sk.scope === targetScope && sk.name === name)
      : undefined;
  const addNotices =
    flavor === 'explore'
      ? addScopes
          .filter((scope) => hasAddNotice(previewAdd.stateOf(scope)))
          .map((scope) => (
            <ExploreAddNotice
              key={scope}
              scope={scope}
              name={name}
              state={previewAdd.stateOf(scope)}
            />
          ))
      : [];
  const harnessLabel = subtitle ? subtitle.charAt(0).toUpperCase() + subtitle.slice(1) : subtitle;

  const levelLabel = scopeLabels[targetScope];
  const linkedFile = linkedEntry?.canonicalPath ?? linkedEntry?.path ?? null;
  const boldName = <EntityName>{name}</EntityName>;
  const sourcePath = renderFilePath(linkedFile ?? source);
  const boldLevel = <strong className="font-medium text-foreground">{levelLabel}</strong>;
  const boldHarness = <strong className="font-medium text-foreground">{harnessLabel}</strong>;
  const pluginName = pluginInfo ? <EntityName>{pluginInfo.plugin}</EntityName> : null;
  const pluginVersion = pluginInfo?.version ? ` (v${pluginInfo.version})` : '';
  const headerLine =
    addNotices.length > 0 ? (
      addNotices
    ) : linked ? (
      <Trans>
        {boldName} is a symlink — its editable source is {sourcePath}. Edit the file there; this
        skill view is read-only.
      </Trans>
    ) : builtin ? (
      <Trans>
        This is a preview of {boldName} — a built-in skill shipped with OpenKnowledge. It's
        read-only.
      </Trans>
    ) : pluginInfo ? (
      <Trans>
        {boldName} is part of the {pluginName} plugin
        {pluginVersion} — read-only. {boldHarness} replaces plugin files on update.
      </Trans>
    ) : foreign ? (
      <Trans>
        {boldName} lives outside this brain, at {sourcePath} — agents running here can't load it.
        Copy it in to edit.
      </Trans>
    ) : detected ? (
      <Trans>
        This is a preview of {boldName}, detected in {boldHarness} at the {boldLevel} level.
      </Trans>
    ) : bundleDisclosure && bundleDisclosure.names.length > 1 ? (
      sourceKind === 'site' ? (
        <Trans>
          This is a preview of {boldName} — one of {bundleDisclosure.names.length} skills at this
          source.
        </Trans>
      ) : (
        <Trans>
          This is a preview of {boldName} — one of {bundleDisclosure.names.length} skills in this
          repo.
        </Trans>
      )
    ) : (
      <Trans>This is a preview of {boldName}.</Trans>
    );

  const headerActions = linked ? (
    <div className="flex items-center gap-1">
      {linkedEntry ? (
        <Button
          variant="ghost"
          size="sm"
          className="px-2"
          data-testid="skill-preview-open-source-file"
          onClick={() => {
            openManagedArtifactTab(skillEntryLiveDocName(linkedEntry));
            requestSkillsDockOpen(false);
            requestFilesSectionReveal();
          }}
        >
          <Trans>Open file</Trans>
        </Button>
      ) : null}
      <SkillEditorActions scope={targetScope} name={name} showNewFile={false} />
    </div>
  ) : storeCopy ? (
    <StoreBuiltinHeaderActions scope={targetScope} name={name} />
  ) : builtin ? (
    <BuiltinHeaderActions scope={targetScope} name={name} />
  ) : (
    <>
      <div className="flex gap-1">
        {detail?.listingUrl ? (
          <a
            href={detail.listingUrl}
            target="_blank"
            rel="noreferrer"
            className={HEADER_LINK_CLASS}
          >
            <Trans>skills.sh</Trans>
            <ArrowUpRightIcon className="h-3.5 w-3.5" />
          </a>
        ) : null}
        {sourceUrl ? (
          <a href={sourceUrl} target="_blank" rel="noreferrer" className={HEADER_LINK_CLASS}>
            {flavor === 'explore' && sourceKind === 'site' ? (
              <Trans>Source</Trans>
            ) : (
              <Trans>Repository</Trans>
            )}
            <ArrowUpRightIcon className="h-3.5 w-3.5" />
          </a>
        ) : null}
      </div>
      {flavor === 'explore'
        ? addScopes.map((scope) => (
            <ExploreAddControl
              key={scope}
              scope={scope}
              previewAdd={previewAdd}
              onOpen={(added) =>
                openSkill(
                  scope,
                  added.name,
                  added.path === undefined ? undefined : { path: added.path },
                )
              }
            />
          ))
        : null}
    </>
  );

  const onBundlePathClick = (clickedPath: string): boolean => {
    if (flavor === 'explore') {
      pushRoute(
        hashFromSkillPreview({
          flavor,
          source,
          name,
          subtitle,
          level,
          path: clickedPath,
        }),
      );
      return true;
    }
    pushRoute(
      hashFromSkillFile({
        scope: targetScope,
        name,
        path: clickedPath,
      }),
    );
    return true;
  };

  return (
    <SkillBundlePreview
      source={source}
      name={name}
      subtitle={subtitle}
      tintKey={subtitle || name}
      onBundlePathClick={onBundlePathClick}
      headerActions={headerActions}
      headerLine={headerLine}
      selectedPath={selectedPath}
      onPreviewMeta={(preview) => {
        const next = detected ? (preview.plugin ?? null) : null;
        setPluginInfo((current) =>
          current?.provider === next?.provider &&
          current?.plugin === next?.plugin &&
          current?.version === next?.version &&
          current?.marketplace === next?.marketplace &&
          current?.repositoryUrl === next?.repositoryUrl
            ? current
            : next,
        );
        setPluginBundle(flavor === 'explore' ? (preview.pluginBundle ?? null) : null);
      }}
      banner={
        bundleDisclosure ? (
          <SkillPluginBundleBanner bundle={bundleDisclosure} source={source} previewedName={name} />
        ) : undefined
      }
      scope={builtin ? targetScope : undefined}
      installedScope={storeCopy ? targetScope : undefined}
      detectedScope={detected || foreign ? targetScope : undefined}
      noPreviewFallback={
        detail?.image && imageOk ? (
          <img
            src={detail.image}
            alt=""
            className="max-h-full max-w-full rounded-xl border border-border bg-muted"
            onError={() => setImageOk(false)}
          />
        ) : undefined
      }
    />
  );
}

function hasAddNotice(state: ExploreAddState): boolean {
  return (
    state.kind === 'name-taken' ||
    state.kind === 'failed' ||
    (state.kind === 'added' && state.warnings.length > 0)
  );
}

function ExploreAddNotice({
  scope,
  name,
  state,
}: {
  scope: SkillScope;
  name: string;
  state: ExploreAddState;
}) {
  const skillName = <EntityName>{name}</EntityName>;
  if (state.kind === 'name-taken')
    return (
      <span role="alert" className="text-warning">
        {scope === 'project' ? (
          <Trans>
            A different skill named {skillName} is already in this brain. Nothing was added.
          </Trans>
        ) : (
          <Trans>
            A different skill named {skillName} is already in your Global skills. Nothing was added.
          </Trans>
        )}{' '}
      </span>
    );
  if (state.kind === 'failed')
    return (
      <span role="alert" className="text-destructive">
        <Trans>Couldn't add {skillName}.</Trans> {state.cause}{' '}
      </span>
    );
  if (state.kind === 'added')
    return (
      <span role="status" className="text-warning">
        {state.warnings.join(' ')}{' '}
      </span>
    );
  return null;
}

function ScopeIcon({ scope }: { scope: SkillScope }) {
  const Icon = scope === 'project' ? BrainIcon : Globe;
  return <Icon aria-hidden="true" />;
}

function ExploreAddControl({
  scope,
  previewAdd,
  onOpen,
}: {
  scope: SkillScope;
  previewAdd: ExplorePreviewAdd;
  onOpen: (added: { name: string; path?: string }) => void;
}): ReactNode {
  const scopeLabels = useSkillScopeLabels();
  const state = previewAdd.stateOf(scope);
  const addedId = useId();
  const openRef = useRef<HTMLButtonElement>(null);
  const focusOpen = useRef(false);
  const added = state.kind === 'added';
  useEffect(() => {
    if (!added || !focusOpen.current) return;
    focusOpen.current = false;
    openRef.current?.focus();
  }, [added]);
  if (state.kind === 'added')
    return (
      <fieldset aria-label={scopeLabels[scope]} className="flex items-center gap-1.5">
        <Badge id={addedId} variant="primary" className="gap-1">
          <ScopeIcon scope={scope} />
          <Trans>Added</Trans>
        </Badge>
        <Button
          ref={openRef}
          variant="outline"
          size="sm"
          aria-describedby={addedId}
          onClick={() => onOpen(state)}
        >
          <Trans>Open</Trans>
        </Button>
      </fieldset>
    );
  const adding = state.kind === 'adding';
  return (
    <Button
      size="sm"
      disabled={adding}
      focusableWhenDisabled
      onClick={() => {
        focusOpen.current = true;
        void previewAdd.add(scope);
      }}
    >
      {adding ? <Spinner aria-hidden="true" className="size-4" /> : <ScopeIcon scope={scope} />}
      <span>
        {scope === 'project' ? (
          adding ? (
            <Trans>Adding to brain</Trans>
          ) : (
            <Trans>Add to brain</Trans>
          )
        ) : adding ? (
          <Trans>Adding to Global</Trans>
        ) : (
          <Trans>Add to Global</Trans>
        )}
      </span>
    </Button>
  );
}
