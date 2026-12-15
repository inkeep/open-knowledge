import type * as z from 'zod';

export function refuseRepeatedEntries(
  context: z.RefinementCtx,
  noun: string,
  [first, firstEntries]: readonly [string, readonly (string | number)[]],
  [second, secondEntries]: readonly [string, readonly (string | number)[]],
): void {
  for (const [field, entries] of [
    [first, firstEntries],
    [second, secondEntries],
  ] as const)
    if (new Set(entries).size !== entries.length)
      context.addIssue({
        code: 'custom',
        path: [field],
        message: `Each ${noun} can appear once in ${field}`,
      });
  const named = new Set(secondEntries);
  if (firstEntries.some((entry) => named.has(entry)))
    context.addIssue({
      code: 'custom',
      message: `A ${noun} cannot be in both ${first} and ${second}`,
    });
}
