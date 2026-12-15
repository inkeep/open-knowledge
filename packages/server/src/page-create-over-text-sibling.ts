import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentSettlingRefusal } from './brain-work-budget.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import type { DocCreateResult } from './storage/providers.ts';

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
  create: (path: DocumentPath, ...rest: Rest) => Promise<DocCreateResult>,
  releaseTextSibling: TextSiblingRelease,
): (path: DocumentPath, ...rest: Rest) => Promise<DocCreateResult> {
  return (path, ...rest) =>
    isSupportedDocFile(path)
      ? overTextSibling(
          () => create(path, ...rest),
          async () =>
            takenFromTextSibling(await releaseTextSibling(path)) === undefined
              ? undefined
              : create(path, ...rest),
        )
      : create(path, ...rest);
}
