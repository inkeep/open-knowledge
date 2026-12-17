import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { DerivedViewChannel } from '@/lib/cc1';

const DOCUMENTS_CHANGED_EVENT = 'openknowledge:documents-changed';
const DERIVED_VIEW_CHANNELS = new Set(DerivedViewChannelSchema.options);

interface DocumentsChangedDetail {
  channels: DerivedViewChannel[];
  dirs?: string[];
  reconnect?: true;
}

export interface DocumentsChangedScope {
  readonly dirs?: readonly string[];
  readonly reconnect?: true;
}

function normalizeChannels(channels: unknown): DerivedViewChannel[] {
  if (channels === undefined || !Array.isArray(channels)) return ['files'];
  return [
    ...new Set(
      channels.filter((channel): channel is DerivedViewChannel =>
        DERIVED_VIEW_CHANNELS.has(channel),
      ),
    ),
  ];
}

export function emitDocumentsChanged(
  channels: DerivedViewChannel[] = ['files'],
  scope?: DocumentsChangedScope,
): void {
  window.dispatchEvent(
    new CustomEvent<DocumentsChangedDetail>(DOCUMENTS_CHANGED_EVENT, {
      detail: {
        channels: normalizeChannels(channels),
        ...(scope?.dirs === undefined ? {} : { dirs: [...scope.dirs] }),
        ...(scope?.reconnect === true ? { reconnect: true } : {}),
      },
    }),
  );
}

export function subscribeToDocumentsChanged(
  onChange: (channels: DerivedViewChannel[], scope?: DocumentsChangedScope) => void,
): () => void {
  const listener = (event: Event) => {
    const detail =
      event instanceof CustomEvent
        ? (event as CustomEvent<DocumentsChangedDetail>).detail
        : undefined;
    const dirs = Array.isArray(detail?.dirs)
      ? detail.dirs.filter((dir): dir is string => typeof dir === 'string')
      : undefined;
    const reconnect = detail?.reconnect === true;
    onChange(
      normalizeChannels(detail?.channels),
      dirs === undefined && !reconnect
        ? undefined
        : {
            ...(dirs === undefined ? {} : { dirs }),
            ...(reconnect ? { reconnect: true } : {}),
          },
    );
  };
  window.addEventListener(DOCUMENTS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(DOCUMENTS_CHANGED_EVENT, listener);
}

const DOC_PERSISTED_EVENT = 'openknowledge:doc-persisted';

interface DocPersistedDetail {
  documentPath: string;
}

export function emitDocPersisted(documentPath: string): void {
  window.dispatchEvent(
    new CustomEvent<DocPersistedDetail>(DOC_PERSISTED_EVENT, { detail: { documentPath } }),
  );
}

export function subscribeToDocPersisted(onPersisted: (documentPath: string) => void): () => void {
  const listener = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const documentPath = (event as CustomEvent<DocPersistedDetail>).detail?.documentPath;
    if (typeof documentPath === 'string' && documentPath.length > 0) onPersisted(documentPath);
  };
  window.addEventListener(DOC_PERSISTED_EVENT, listener);
  return () => window.removeEventListener(DOC_PERSISTED_EVENT, listener);
}

const SKILLS_CHANGED_EVENT = 'openknowledge:skills-changed';

export function emitSkillsChanged(): void {
  window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT));
}

export function subscribeToSkillsChanged(onChange: () => void): () => void {
  const listener = () => onChange();
  window.addEventListener(SKILLS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(SKILLS_CHANGED_EVENT, listener);
}

const hiddenMovingSkills = new Set<string>();
const movingSkillKey = (scope: SkillScope, name: string) => `${scope}\u0000${name}`;

export function beginOptimisticSkillMove(fromScope: SkillScope, name: string): void {
  hiddenMovingSkills.add(movingSkillKey(fromScope, name));
  emitSkillsChanged();
}

export function endOptimisticSkillMove(fromScope: SkillScope, name: string): void {
  if (hiddenMovingSkills.delete(movingSkillKey(fromScope, name))) emitSkillsChanged();
}

const pendingSkillWrites = new Map<string, number>();
const pendingSkillRelocations = new Map<string, number>();

registerBrainScopeReset(() => pendingSkillRelocations.clear());

function holdSkill(holds: Map<string, number>, key: string): void {
  holds.set(key, (holds.get(key) ?? 0) + 1);
}

function releaseSkill(holds: Map<string, number>, key: string): boolean {
  const count = holds.get(key);
  if (count === undefined) return false;
  if (count <= 1) holds.delete(key);
  else holds.set(key, count - 1);
  return true;
}

export function beginSkillWrite(scope: SkillScope, name: string): void {
  holdSkill(pendingSkillWrites, movingSkillKey(scope, name));
  emitSkillsChanged();
}

export function endSkillWrite(scope: SkillScope, name: string): void {
  if (releaseSkill(pendingSkillWrites, movingSkillKey(scope, name))) emitSkillsChanged();
}

export function isSkillWritePending(scope: SkillScope, name: string): boolean {
  return pendingSkillWrites.has(movingSkillKey(scope, name));
}

export function beginSkillRelocation(scope: SkillScope, name: string): void {
  holdSkill(pendingSkillRelocations, movingSkillKey(scope, name));
  beginSkillWrite(scope, name);
}

export function endSkillRelocation(scope: SkillScope, name: string): void {
  releaseSkill(pendingSkillRelocations, movingSkillKey(scope, name));
  endSkillWrite(scope, name);
}

export function isSkillRelocating(scope: SkillScope, name: string): boolean {
  return pendingSkillRelocations.has(movingSkillKey(scope, name));
}

export function pendingSkillWritesKey(): string {
  return [...pendingSkillWrites.keys()].sort().join('\u0001');
}

export function isOptimisticallyMoving(scope: SkillScope, name: string): boolean {
  return hiddenMovingSkills.has(movingSkillKey(scope, name));
}

export function applyOptimisticSkillMoves<T extends { scope: SkillScope; name: string }>(
  skills: readonly T[],
): readonly T[] {
  if (hiddenMovingSkills.size === 0) return skills;
  return skills.filter((s) => !hiddenMovingSkills.has(movingSkillKey(s.scope, s.name)));
}
