import { stripMdExt } from '@inkeep/openknowledge-core/constants/cc1';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';

export function isDocumentRefusal(error: unknown): boolean {
  const { source, status } = classifyPublicApiError(error);
  return source === 'api' && (status === 401 || status === 403 || status === 404);
}

export function wikiTargetDocumentNames(target: string): readonly string[] {
  const stem = stripMdExt(target);
  return stem === target ? [target] : [target, stem];
}

export function pagePathsOfName(name: string): readonly string[] {
  return [`${name}.md`, `${name}.mdx`];
}

export function documentPathsOfNames(names: readonly string[]): readonly string[] {
  return names.flatMap((name) =>
    stripMdExt(name) === name ? [...pagePathsOfName(name), name] : pagePathsOfName(name),
  );
}

export async function readFirstDocument<T>(
  paths: readonly string[],
  read: (path: string) => Promise<T>,
): Promise<T> {
  const outcomes = paths.map((path) =>
    read(path).then(
      (value) => ({ found: true, value }) as const,
      (reason: unknown) => ({ found: false, reason }) as const,
    ),
  );
  let refusal: unknown;
  for (const pending of outcomes) {
    const outcome = await pending;
    if (outcome.found) return outcome.value;
    if (!isDocumentRefusal(outcome.reason)) throw outcome.reason;
    refusal ??= outcome.reason;
  }
  throw refusal;
}
