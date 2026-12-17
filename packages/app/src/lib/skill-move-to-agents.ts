import { AGENTS_SKILLS_ROOT } from '@inkeep/openknowledge-core/constants/skills';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import {
  isProtectedSkillName,
  locateServedSkillPath,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { createElement, Fragment, type ReactNode, useSyncExternalStore } from 'react';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { whenSkillsListShows } from '@/hooks/use-skills';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import {
  beginSkillRelocation,
  endSkillRelocation,
  subscribeToDocumentsChanged,
  subscribeToSkillsChanged,
} from '@/lib/documents-events';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { SKILL_NAME_TAKEN } from '@/lib/skill-install-messages';
import { skillHostRootDir } from '@/lib/skill-scope';
import { installSkill, type SkillInstallRefusalReason } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

type SkillMoveState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'moving' }
  | {
      readonly kind: 'failed';
      readonly sentences: readonly MessageDescriptor[];
      readonly content: ReactNode;
      readonly detail?: string;
      readonly retryable: boolean;
      readonly from?: string;
    }
  | { readonly kind: 'moved'; readonly from: string };

const IDLE: SkillMoveState = { kind: 'idle' };
const MOVING: SkillMoveState = { kind: 'moving' };

let states: ReadonlyMap<string, SkillMoveState> = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function keyOf(skill: Pick<SkillsListEntry, 'scope' | 'name'>): string {
  return `${skill.scope}\u0000${skill.name}`;
}

function stateOf(key: string): SkillMoveState {
  return states.get(key) ?? IDLE;
}

function setState(key: string, next: SkillMoveState): void {
  const copy = new Map(states);
  copy.set(key, next);
  states = copy;
  for (const listener of listeners) listener();
}

registerBrainScopeReset(() => {
  states = new Map();
  for (const listener of listeners) listener();
});

function dropStandingRefusals(): void {
  const standing = [...states].filter(
    ([, state]) => state.kind === 'failed' && !state.retryable && state.from !== undefined,
  );
  if (standing.length === 0) return;
  const copy = new Map(states);
  for (const [key] of standing) copy.delete(key);
  states = copy;
  for (const listener of listeners) listener();
}

if (typeof window !== 'undefined') {
  subscribeToSkillsChanged(dropStandingRefusals);
  subscribeToDocumentsChanged((channels) => {
    if (channels.includes('files')) dropStandingRefusals();
  });
}

function ownRoot(skill: Pick<SkillsListEntry, 'scope' | 'path'>): string {
  const root = skill.path.split('/').slice(0, -2).join('/');
  return skill.scope === 'global' ? `~/${root}` : root;
}

function identicalCopyHosts(skill: SkillsListEntry): string[] {
  const linked = new Set(skill.symlinkedHosts ?? []);
  const own = ownRoot(skill);
  return skill.hosts.filter(
    (host) => !linked.has(host) && skillHostRootDir(host, skill.scope) !== own,
  );
}

function hostsToMove(skill: SkillsListEntry): string[] {
  if (skill.path.startsWith(`${AGENTS_SKILLS_ROOT}/`)) return identicalCopyHosts(skill);
  const own = locateServedSkillPath(skill.path)?.host;
  return own === undefined ? [] : [own];
}

function moveSignature(skill: SkillsListEntry): string {
  return `${skill.path}\u0000${identicalCopyHosts(skill).join(',')}\u0000${(skill.conflictHosts ?? []).join(',')}`;
}

function offersMoveToAgents(skill: SkillsListEntry): boolean {
  if (
    skill.managed === true ||
    skill.hostQualifier !== undefined ||
    isProtectedSkillName(skill.name)
  )
    return false;
  return !skill.path.startsWith(`${AGENTS_SKILLS_ROOT}/`) || identicalCopyHosts(skill).length > 0;
}

function agentsSkillsRootFor(skill: Pick<SkillsListEntry, 'scope'>): string {
  return skillHostRootDir('agents', skill.scope);
}

function refusalCopy(reason: SkillInstallRefusalReason | undefined): MessageDescriptor {
  switch (reason) {
    case 'name-taken':
      return SKILL_NAME_TAKEN;
    case 'folder-linked':
      return msg({
        message:
          '{parent} or {root} is a link to another folder. Remove that link from a terminal or ask your agent, then try again.',
      });
    case 'changed':
      return msg`It changed while it was moving. Try again.`;
    case 'forbidden':
      return msg`You don't have permission to change skills here.`;
    case 'forked':
      return msg`It has different copies in more than one tool folder. Rename or delete the copy you don't want, then try again.`;
    case undefined:
      return msg`Try again.`;
    default:
      return assertNeverRefusalReason(reason);
  }
}

function assertNeverRefusalReason(reason: never): never {
  throw new Error(`unhandled install refusal reason: ${JSON.stringify(reason)}`);
}

function fail(key: string, failure: Omit<Extract<SkillMoveState, { kind: 'failed' }>, 'kind'>) {
  setState(key, { kind: 'failed', ...failure });
  toast.show({ title: failure.content, tone: 'error' });
}

export async function moveSkillToAgents(skill: SkillsListEntry): Promise<void> {
  const key = keyOf(skill);
  if (stateOf(key).kind === 'moving') return;
  const requestScope = takeBrainRequestScope();
  const root = agentsSkillsRootFor(skill);
  const name = skill.name;
  const textValues = { name: escapeNameForDisplay(name), root: escapeNameForDisplay(root) };
  const richValues = {
    name: renderEntityName(name),
    root: renderFilePath(root),
  };
  const moving = hostsToMove(skill);
  const host =
    skill.scope === 'project' && skill.conflictHosts?.length
      ? locateServedSkillPath(skill.path)?.host
      : undefined;
  setState(key, MOVING);
  beginSkillRelocation(skill.scope, name);
  const result = await installSkill(
    { scope: skill.scope, name, ...(host === undefined ? {} : { host }), source: 'agents' },
    requestScope,
  );
  const relocated =
    !requestScope.signal.aborted &&
    (result.ok
      ? moving.every((each) => result.hosts.includes(each))
      : result.outcome === 'committed');
  if (relocated)
    void whenSkillsListShows((skills) =>
      skills.some(
        (s) =>
          s.scope === skill.scope &&
          s.name === name &&
          moving.every((each) => s.symlinkedHosts?.includes(each)),
      ),
    ).then(() => endSkillRelocation(skill.scope, name));
  else endSkillRelocation(skill.scope, name);
  if (requestScope.signal.aborted) return;
  if (result.ok && moving.every((each) => result.hosts.includes(each))) {
    setState(key, { kind: 'moved', from: moveSignature(skill) });
    toast.show({
      title: renderLocalizedMessage(msg({ message: 'Moved {name} to {root}' }), richValues),
      tone: 'success',
    });
    return;
  }
  if (!result.ok && result.outcome === 'committed') {
    setState(key, { kind: 'moved', from: moveSignature(skill) });
    toast.show({
      title: renderLocalizedMessage(
        msg({ message: "Moved {name} to {root}, but a later step didn't finish." }),
        richValues,
      ),
      tone: 'warning',
    });
    return;
  }
  if (!result.ok && result.outcome === 'unknown') {
    const own = ownRoot(skill);
    const message = msg({
      message:
        "Couldn't move {name} to {root}, and some of its files may not be back where they were. Check {own} and {root}.",
    });
    fail(key, {
      sentences: [{ ...message, values: { ...textValues, own: escapeNameForDisplay(own) } }],
      content: renderLocalizedMessage(message, { ...richValues, own: renderFilePath(own) }),
      detail: [result.error, result.detail].filter(Boolean).join(' '),
      retryable: false,
    });
    return;
  }
  const reason = result.ok ? 'changed' : result.reason;
  const message = msg({ message: "Couldn't move {name} to {root}." });
  const refusal = refusalCopy(reason);
  const parent = root.slice(0, root.lastIndexOf('/'));
  fail(key, {
    sentences: [
      { ...message, values: textValues },
      { ...refusal, values: { ...textValues, parent: escapeNameForDisplay(parent) } },
    ],
    content: createElement(
      Fragment,
      null,
      renderLocalizedMessage(message, richValues),
      ' ',
      renderLocalizedMessage(refusal, { ...richValues, parent: renderFilePath(parent) }),
    ),
    ...(result.ok || reason === 'forked' ? {} : { detail: result.error }),
    retryable:
      reason !== 'forbidden' &&
      reason !== 'forked' &&
      !(reason === 'name-taken' && skill.scope === 'project'),
    from: moveSignature(skill),
  });
}

export function useSkillMoveToAgents(skill: SkillsListEntry): {
  state: SkillMoveState;
  offered: boolean;
  move: () => void;
} {
  const key = keyOf(skill);
  const snapshot = () => stateOf(key);
  const stored = useSyncExternalStore(subscribe, snapshot, snapshot);
  const state =
    stored.kind === 'failed' && stored.from !== undefined && stored.from !== moveSignature(skill)
      ? IDLE
      : stored;
  const offered =
    offersMoveToAgents(skill) && !(state.kind === 'moved' && state.from === moveSignature(skill));
  return { state, offered, move: () => void moveSkillToAgents(skill) };
}
