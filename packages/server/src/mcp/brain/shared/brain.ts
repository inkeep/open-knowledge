import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type { ToolError } from './schemas.ts';

export interface BrainName {
  readonly scope: string;
  readonly name: string;
}

export type BrainNameSource = BrainName | (() => Promise<BrainName | undefined>);

export type BrainResolution<Brain extends BrainName> =
  | { readonly ok: true; readonly project: Brain }
  | { readonly ok: false; readonly error: ToolError };

export const LOCAL_BRAIN_SCOPE = 'this-device';

const EARLIER_LOCAL_BRAIN_SCOPES: readonly string[] = ['brains', 'projects'];

function selectorScope(scope: string): string {
  return EARLIER_LOCAL_BRAIN_SCOPES.includes(scope) ? LOCAL_BRAIN_SCOPE : scope;
}

export function namesLocalBrain(selector: string): boolean {
  const slash = selector.indexOf('/');
  return slash !== -1 && selectorScope(selector.slice(0, slash)) === LOCAL_BRAIN_SCOPE;
}

export function qualifiedName(project: BrainName): string {
  return `${project.scope}/${project.name}`;
}

function unresolved(
  code: ErrorName,
  message: string,
  candidates: readonly BrainName[],
): { readonly ok: false; readonly error: ToolError } {
  const names = [...new Set(candidates.map(qualifiedName))].sort();
  return {
    ok: false,
    error: {
      code,
      message:
        names.length === 0
          ? `${message} No brain on this connection can be named.`
          : `${message} Use one of: ${names.join(', ')}.`,
    },
  };
}

function isCloud(project: BrainName): boolean {
  return 'id' in project && typeof project.id === 'string' && project.id.startsWith('cloud:');
}

function hasBrainId(project: BrainName, id: string): boolean {
  return (
    ('id' in project && project.id === id) || ('projectId' in project && project.projectId === id)
  );
}

export function resolveBrain<Brain extends BrainName>(
  selector: string | undefined,
  reachable: readonly Brain[],
  current?: Brain,
): BrainResolution<Brain> {
  if (selector === undefined)
    return current
      ? { ok: true, project: current }
      : unresolved('brain-required', 'Name a brain with `brain`.', reachable);
  const byId = reachable.find((project) => hasBrainId(project, selector));
  if (byId !== undefined) return { ok: true, project: byId };
  const slash = selector.indexOf('/');
  const matches = reachable.filter((project) =>
    slash === -1
      ? project.name === selector
      : selectorScope(project.scope) === selectorScope(selector.slice(0, slash)) &&
        project.name === selector.slice(slash + 1),
  );
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return { ok: true, project: only };
  if (matches.length > 1 && matches.some(isCloud) && !matches.every(isCloud))
    return {
      ok: false,
      error: {
        code: 'ambiguous-brain',
        message: `\`${selector}\` names both a local brain and an ${DESKTOP_PRODUCTS.cloud.productName} brain, so nothing ran. It could be ${[...new Set(matches.map(qualifiedName))].sort().join(' or ')}.`,
      },
    };
  if (matches.length > 1)
    return unresolved('ambiguous-brain', `\`${selector}\` names more than one brain.`, matches);
  return unresolved('unknown-brain', `No reachable brain is named \`${selector}\`.`, reachable);
}
