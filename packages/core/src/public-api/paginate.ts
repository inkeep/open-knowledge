export async function* paginate<TInput extends object, TItem>(
  list: (
    input: NoInfer<TInput> & { cursor?: string },
  ) => Promise<{ items: TItem[]; nextCursor: string | null; revision?: string }>,
  input: TInput & { cursor?: string },
): AsyncGenerator<TItem> {
  const seen = new Set<string>();
  let cursor = input.cursor;
  if (cursor !== undefined) seen.add(cursor);
  let first: { readonly revision: string | undefined } | undefined;
  do {
    const page = await list({ ...input, cursor });
    first ??= { revision: page.revision };
    if (page.revision !== first.revision)
      throw new Error('The listing changed while it was paged; list again from the first page.');
    yield* page.items;
    cursor = page.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error('The API repeated a page cursor.');
      seen.add(cursor);
    }
  } while (cursor !== undefined);
}
