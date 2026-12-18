import type { SkillSearchResult } from '@inkeep/openknowledge-core';
import { MalformedSkillSourceError, parseSkillsShCatalogSource } from '@inkeep/openknowledge-core';
import { z } from 'zod';
import {
  KeyedListChangedError,
  keyedListPage,
  readKeyedListCursor,
} from '../bounded-list-cursor.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import type { SkillFetchTransports } from '../skills-marketplace/acquire.ts';
import {
  assertPublicHost,
  discoverMarketplaceCatalog,
  readWithListing,
} from '../skills-marketplace/acquire.ts';
import {
  marketplaceSkillDetail,
  popularMarketplaceSkills,
  previewMarketplaceSkill,
  registryUnreachable,
  searchMarketplaceSkills,
  searchMarketplaceSkillsWithGitHubFallback,
  skillSourceProblem,
} from '../skills-served/studio-marketplace.ts';
import type { PublicApiErrorFactories } from './handler.ts';
import { type OperationErrors, runOperation } from './operations.ts';

const INVALID_REGISTRY_CURSOR =
  'This cursor is not a nextCursor the skill registry list issued. List again from the first page.';

const REGISTRY_CURSOR_VERSION = 2;

const REGISTRY_CURSOR_LEAD = z.tuple([
  z.literal(REGISTRY_CURSOR_VERSION),
  z.number().int().min(-1),
]);

const LISTING_KEY_SEPARATOR = '\u0000';

function registryCursor(input: { readonly cursor?: string }) {
  const read = readKeyedListCursor(input.cursor, REGISTRY_CURSOR_LEAD);
  if (read.kind === 'malformed')
    throw operationProblem(400, 'invalid-request', INVALID_REGISTRY_CURSOR);
  return { after: read.after };
}

function registryPage(
  listings: readonly SkillSearchResult[],
  { after }: ReturnType<typeof registryCursor>,
  limit: number,
  errors: PublicApiErrorFactories<'PRECONDITION_FAILED'>,
) {
  return keyedListPage(
    listings,
    {
      after,
      limit,
      anchorGone: () => {
        const changed = new KeyedListChangedError();
        return errors.PRECONDITION_FAILED({ message: changed.message, cause: changed });
      },
    },
    {
      lead: (listing): readonly [typeof REGISTRY_CURSOR_VERSION, number] => [
        REGISTRY_CURSOR_VERSION,
        listing.installs ?? -1,
      ],
      compareLead: (a, b) => b[1] - a[1],
      key: ({ source, name }) => `${source}${LISTING_KEY_SEPARATOR}${name}`,
    },
  );
}

function registryOperation<T>(
  errors: OperationErrors,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
) {
  return runOperation(errors, async () => {
    signal?.throwIfAborted();
    const answer = await read().catch((error: unknown) => {
      if (error instanceof BrainOperationError) signal?.throwIfAborted();
      throw error;
    });
    signal?.throwIfAborted();
    return answer;
  });
}

export function createSkillRegistryReader(
  transports: SkillFetchTransports,
  options: { readonly skillSearchGitHubFallback?: boolean } = {},
) {
  const fetchImpl = transports.registry;
  return {
    search: (
      input: { readonly query: string; readonly limit: number },
      errors: OperationErrors,
      signal?: AbortSignal,
    ) =>
      registryOperation(errors, signal, async () => {
        const found = await (options.skillSearchGitHubFallback === true
          ? searchMarketplaceSkillsWithGitHubFallback(
              fetchImpl,
              input.query,
              input.limit,
              'registry-unreachable',
              signal,
            )
          : searchMarketplaceSkills(fetchImpl, input.query, input.limit, signal));
        return {
          items: found.items.map(({ name, source, description, installs }) => ({
            name,
            source,
            description: description === '' ? null : description,
            installs,
          })),
          degraded: found.backend === 'github_fallback',
        };
      }),
    list: (
      input: {
        readonly cursor?: string;
        readonly limit: number;
        readonly includeTotalCount?: boolean;
      },
      errors: OperationErrors & PublicApiErrorFactories<'PRECONDITION_FAILED'>,
      signal?: AbortSignal,
    ) =>
      registryOperation(errors, signal, async () => {
        const cursor = registryCursor(input);
        const listed = await popularMarketplaceSkills(fetchImpl, signal);
        if (listed.items.length === 0) throw registryUnreachable('skills.sh answered no listings.');
        const page = registryPage(listed.items, cursor, input.limit, errors);
        return {
          items: page.items.map(({ name, source, installs }) => ({
            name,
            source,
            description: null,
            installs,
          })),
          nextCursor: page.nextCursor,
          ...(input.includeTotalCount === true ? { totalCount: listed.items.length } : {}),
        };
      }),
    get: (
      input: {
        readonly source: string;
        readonly name?: string;
        readonly includeContent?: boolean;
      },
      errors: OperationErrors,
      signal?: AbortSignal,
    ) =>
      registryOperation(errors, signal, async () => {
        const { listing, filesFrom } = registryListing(input.source, input.name);
        if (input.includeContent !== true)
          return cardOf(await marketplaceSkillDetail(fetchImpl, listing, { signal }));
        const { content: fetched, listing: detail } = await readWithListing({
          signal,
          read: () => previewMarketplaceSkill({ ...transports, signal }, filesFrom),
          listing: (listingSignal) =>
            marketplaceSkillDetail(fetchImpl, listing, { bestEffort: true, signal: listingSignal }),
        });
        return {
          ...cardOf(detail),
          files: [
            { path: 'SKILL.md', text: fetched.skillMd },
            ...fetched.files.map(({ relPath, content }) => ({
              path: relPath,
              text: content,
            })),
          ],
        };
      }),
    discover: (input: { readonly source: string }, errors: OperationErrors, signal?: AbortSignal) =>
      registryOperation(errors, signal, async () => {
        try {
          const { source, skills } = await discoverMarketplaceCatalog(input.source, {
            ...transports,
            signal,
          });
          return {
            items: skills.map(({ name, description, installs }) => ({
              name,
              source,
              description,
              installs: installs ?? null,
            })),
          };
        } catch (error) {
          throw skillSourceProblem(error);
        }
      }),
  };
}

const SKILLS_SH_LISTING =
  /^(?:https?:\/\/)?(?:www\.)?skills\.sh\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/?$/i;

function decodedListingSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw skillSourceProblem(new MalformedSkillSourceError());
  }
}

function registryListing(source: string, name: string | undefined) {
  const listing = SKILLS_SH_LISTING.exec(source.trim())?.slice(1).map(decodedListingSegment);
  const [first = '', second = '', ...rest] = listing ?? source.trim().split('/');
  const catalog = listing && first === 'site' ? second : [first, second].filter(Boolean).join('/');
  const parsed = parseSkillsShCatalogSource(catalog);
  if (parsed?.kind === 'site') {
    try {
      assertPublicHost(`https://${parsed.hostname}`);
    } catch (error) {
      throw skillSourceProblem(error);
    }
  }
  if (parsed === null)
    throw operationProblem(
      400,
      'url-not-allowed',
      'Only skill registry listing URLs, GitHub owner/repo sources and website catalogs can be read; git URLs and local paths are not available.',
    );
  const skill = name ?? rest.filter(Boolean).at(-1);
  if (skill === undefined)
    throw operationProblem(
      400,
      'invalid-request',
      'Pass name unless source is a skill registry listing URL or a subpath that names one skill.',
    );
  const named = { source: catalog, name: skill };
  return { listing: named, filesFrom: listing ? named : { source, name } };
}

function cardOf(card: Awaited<ReturnType<typeof marketplaceSkillDetail>>) {
  return {
    title: card.title,
    description: card.description === '' ? null : card.description,
    image: card.image,
    listingUrl: card.listingUrl,
  };
}
