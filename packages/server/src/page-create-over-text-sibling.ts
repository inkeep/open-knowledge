import { documentSettlingRefusal } from './brain-work-budget.ts';
import type { DocCreateResult, DocFileSuffix, DocName } from './storage/providers.ts';

type NameOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type TextSiblingAnswer<Taken extends { readonly ok: true }> =
  | Taken
  | { readonly ok: false; readonly reason: 'not-found' | 'changed' | 'busy' | 'refused' };

export type TextSiblingRelease = (
  pagePath: string,
) => Promise<TextSiblingAnswer<{ readonly ok: true }>>;

export function textSiblingReleaseOf(
  release: (pagePath: string) => Promise<boolean>,
): TextSiblingRelease {
  return async (pagePath) =>
    (await release(pagePath)) ? { ok: true } : { ok: false, reason: 'not-found' };
}

export function takenFromTextSibling<Taken extends { readonly ok: true }>(
  answer: TextSiblingAnswer<Taken>,
): Taken | undefined {
  if (answer.ok) return answer;
  if (answer.reason === 'busy' || answer.reason === 'changed') throw documentSettlingRefusal();
  return undefined;
}

export async function overTextSibling<Outcome extends NameOutcome, Taken extends NameOutcome>(
  attempt: () => Promise<Outcome>,
  takeName: () => Promise<Taken | undefined>,
): Promise<Outcome | Taken> {
  const outcome = await attempt();
  if (outcome.ok || (outcome.reason !== 'duplicate' && outcome.reason !== 'name-collision'))
    return outcome;
  return (await takeName()) ?? outcome;
}

export function createPageOverTextSibling<Rest extends readonly unknown[]>(
  create: (name: DocName, suffix: DocFileSuffix, ...rest: Rest) => Promise<DocCreateResult>,
  releaseTextSibling: TextSiblingRelease,
): (name: DocName, suffix: DocFileSuffix, ...rest: Rest) => Promise<DocCreateResult> {
  return (name, suffix, ...rest) =>
    suffix === ''
      ? create(name, suffix, ...rest)
      : overTextSibling(
          () => create(name, suffix, ...rest),
          async () =>
            takenFromTextSibling(await releaseTextSibling(`${name}${suffix}`)) === undefined
              ? undefined
              : create(name, suffix, ...rest),
        );
}
