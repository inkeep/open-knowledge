import {
  AGENTS_SKILLS_ROOT,
  FrontmatterValueSchema,
  SkillInstallRequestSchema,
  SkillMoveRequestSchema,
  SkillPutRequestSchema,
} from '@inkeep/openknowledge-core';
import { publicApiContract, replyWarnings } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { z } from 'zod';
import type { RawWriterId } from '../agent-id.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { principalDisplayName } from '../identity/principal-resolver.ts';
import type { SkillFetchTransports, WebsiteSkillTransport } from '../skills-marketplace/acquire.ts';
import type { SkillCatalog } from '../skills-served/catalog.ts';
import { BrainSkillImportRequestSchema } from '../skills-served/studio-api-contract.ts';
import type { StudioSkillProvenanceHost } from '../skills-served/studio-provenance.ts';
import {
  listStudioSkills,
  listStudioSkillsNamed,
  readStudioSkillRecord,
} from '../skills-served/studio-reads.ts';
import type { LocalSkillHost, StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import { studioReplyWarnings } from '../skills-served/studio-warnings.ts';
import {
  deletePreferredSkill,
  duplicateStudioSkill,
  forkedCopy,
  importStudioSkill,
  installStudioSkill,
  patchStudioSkillLists,
  putStudioSkill,
  reimportStudioSkill,
  renameStudioSkill,
  resolveStudioSkillFork,
  revertImportedSkill,
} from '../skills-served/studio-writes.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { answeringCreatedOrExisting } from './handler.ts';
import {
  agentAttribution,
  creatorWriterId,
  requestWriterId,
  runOperation,
  type WriterContext,
} from './operations.ts';
import { skillNamePage } from './skill-list-page.ts';
import { type BrainSkillRecord, skillRecords } from './skill-records.ts';

export interface BrainSkillsPublicApiOptions extends BrainFamilyOptions {
  readonly catalog?: SkillCatalog;
  readonly stores?: StudioSkillStoreFor;
  readonly fetch?: typeof fetch;
  readonly websiteTransport: WebsiteSkillTransport;
  readonly localSkills?: LocalSkillHost;
  readonly skillProvenance?: StudioSkillProvenanceHost;
}

const scope = 'project' as const;

type StoreContext = WriterContext;

const OtherFrontmatterSchema = z.record(z.string(), FrontmatterValueSchema);

function skillFrontmatter(
  name: string,
  frontmatter: { readonly name?: string; readonly description: string } & Record<string, unknown>,
) {
  const { name: named, description, ...other } = frontmatter;
  if (named !== undefined && named !== name)
    throw operationProblem(
      400,
      'invalid-request',
      `frontmatter.name is ${named} but the skill is ${name}; rename the skill with the move operation instead.`,
    );
  const parsed = OtherFrontmatterSchema.safeParse(other);
  if (!parsed.success)
    throw operationProblem(
      400,
      'invalid-request',
      'Frontmatter values must be strings, numbers, booleans, lists or maps.',
    );
  return { known: { name, description }, other: parsed.data };
}

const servedSkills = { brains: { skills: publicApiContract.brains.skills } };

export function createBrainSkillsPublicApi(options: BrainSkillsPublicApiOptions) {
  const family = brainFamily(options, { resource: 'brain' });
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const transports: SkillFetchTransports = {
    registry: fetchImpl,
    website: options.websiteTransport,
  };
  const catalog = () => {
    if (!options.catalog) throw operationProblem(404, 'not-found', 'This brain has no skills.');
    return options.catalog;
  };
  const stores = (): StudioSkillStoreFor => {
    if (!options.stores)
      throw operationProblem(501, 'not-implemented', 'Skill changes are unavailable.');
    return options.stores;
  };
  const writer = (context: StoreContext): Parameters<StudioSkillStoreFor>[0] => {
    const { actionAccess } = context.actor;
    const principal = context.actor.actor.id;
    const agent = agentAttribution(context);
    const agentDisplayName =
      context.agentIdentity?.kind === 'identified' ? context.agentIdentity.agentName : undefined;
    const displayName =
      agentDisplayName ??
      (context.principal === undefined ? undefined : principalDisplayName(context.principal));
    return {
      id: agent?.session ?? principal,
      refusalHandler: 'public-api',
      ...(agent === undefined ? {} : { session: agent.session, onBehalfOf: principal }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(actionAccess === undefined ? {} : { actionAccess }),
      ...(context.writer === undefined ? {} : { writer: context.writer }),
    };
  };
  const listOptions = (
    skills: SkillCatalog,
    includeContent: boolean | undefined,
    signal?: AbortSignal,
  ) => ({
    provenance: options.skillProvenance?.forList(skills),
    local: options.localSkills,
    content: includeContent === true,
    rawSkillMd: true,
    ...(signal === undefined ? {} : { signal }),
  });
  const writerStore = async (
    context: StoreContext,
    writerId: (session: string) => RawWriterId | undefined,
  ) => {
    const storeFor = stores();
    await context.actor.actionAccess?.require();
    const attributed = writer(context);
    return storeFor({
      ...attributed,
      suppliedWriterId: writerId(attributed.session ?? attributed.id),
    });
  };
  const store = (context: StoreContext) =>
    writerStore(context, (session) => requestWriterId(context, session));
  const creatorStore = (context: StoreContext) =>
    writerStore(context, (session) => creatorWriterId(context, session));
  const named = async (
    name: string,
    includeContent?: boolean,
    signal?: AbortSignal,
  ): Promise<BrainSkillRecord[]> => {
    const skills = catalog();
    const listed = await listStudioSkills(
      skills,
      scope,
      listOptions(skills, includeContent, signal),
    );
    return skillRecords(listed.skills.filter((entry) => entry.name === name));
  };
  const skillNamed = async (name: string): Promise<BrainSkillRecord> => {
    const [skill] = await named(name);
    if (skill === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
    return skill;
  };

  const skillsApi = implement(servedSkills)
    .$context<BrainRequestContext>()
    .use(family.authorized)
    .use(family.owned)
    .use(family.semantics).brains.skills;
  const skills = family.serve({
    brains: {
      skills: {
        list: skillsApi.list.handler(({ input, errors, signal }) =>
          runOperation(errors, async () => {
            const page = (names: Iterable<string>) => skillNamePage(input.brainId, names, input);
            const counted = (totalCount: number) => (input.includeTotalCount ? { totalCount } : {});
            if (!options.catalog) {
              const empty = page([]);
              return {
                items: [],
                nextCursor: empty.nextCursor,
                ...counted(empty.totalCount),
                etag: null,
                hostAliases: {},
              };
            }
            const listing = await options.catalog.listServedSkillsWithRevision();
            const { names, nextCursor, totalCount } = page(listing.skills.map(({ name }) => name));
            const listed = await listStudioSkillsNamed(
              options.catalog,
              listing,
              new Set(names),
              listOptions(options.catalog, input.includeContent, signal),
            );
            const records = new Map(
              skillRecords(listed.skills).map((skill) => [skill.name, skill]),
            );
            return {
              items: names.flatMap((name) => records.get(name) ?? []),
              nextCursor,
              ...counted(totalCount),
              etag: listed.revision ?? null,
              hostAliases: { ...options.catalog.skillLinks?.().hostAliases },
            };
          }),
        ),
        get: skillsApi.get.handler(({ input, errors, signal }) =>
          runOperation(errors, async () => {
            const skills = catalog();
            const [skill] = skillRecords([
              await readStudioSkillRecord(
                skills,
                { name: input.name, scope },
                listOptions(skills, input.includeContent, signal),
              ),
            ]);
            if (skill === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
            const copies = await listStudioSkills(skills, scope, {
              local: options.localSkills,
              ...(signal === undefined ? {} : { signal }),
            });
            const [forks] = skillRecords(copies.skills.filter(({ name }) => name === input.name));
            return { ...skill, forks: forks?.forks ?? [] };
          }),
        ),
        update: skillsApi.update.handler(
          answeringCreatedOrExisting(({ input, errors, context }) =>
            runOperation(errors, async () => {
              const { known, other } = skillFrontmatter(input.name, input.frontmatter);
              const put = await putStudioSkill(
                await store(context),
                SkillPutRequestSchema.parse({
                  scope,
                  name: input.name,
                  frontmatter: known,
                  body: input.body,
                  summary: input.summary,
                }),
                other,
              );
              return {
                created: put.created,
                answer: {
                  skill: await skillNamed(input.name),
                  created: put.created,
                  ...studioReplyWarnings(put.warnings, put.warningCodes, 'skill_body_too_long'),
                },
              };
            }),
          ),
        ),
        patch: skillsApi.patch.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            await patchStudioSkillLists(await store(context), {
              name: input.name,
              listChanges: input.listChanges,
              summary: input.summary,
            });
            return { skill: await skillNamed(input.name) };
          }),
        ),
        delete: skillsApi.delete.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const skillStore = await store(context);
            const [skill] = options.catalog ? await named(input.name) : [];
            const { existed, deletion, keptWarnings } = await deletePreferredSkill(
              skillStore,
              input.name,
            );
            return {
              existed,
              skill: existed ? (skill ?? null) : null,
              trashEntryId: deletion?.trashEntryId ?? null,
              trashEntryExpiresAt: deletion?.trashEntryExpiresAt ?? null,
              ...studioReplyWarnings(keptWarnings, [], 'skill_copy_kept'),
            };
          }),
        ),
        move: skillsApi.move.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const skillStore = await store(context);
            await skillNamed(input.name);
            const moved = await renameStudioSkill(
              skillStore,
              SkillMoveRequestSchema.parse({ scope, fromName: input.name, toName: input.toName }),
              { preferredFolderOnly: true },
            );
            return {
              from: moved.from,
              to: moved.to,
              ...replyWarnings(moved.warnings),
            };
          }),
        ),
        duplicate: skillsApi.duplicate.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            await duplicateStudioSkill(await creatorStore(context), {
              scope,
              name: input.name,
              toName: input.toName,
            });
            return { skill: await skillNamed(input.toName) };
          }),
        ),
        moveToAgents: skillsApi.moveToAgents.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const skillStore = await store(context);
            const before = await skillNamed(input.name);
            if (before.forks.length > 0)
              throw forkedCopy(
                `${input.name} has different copies in more than one AI tool folder, so it was not moved. Choose the copy to keep with brains_skills_resolveFork.`,
              );
            const installed = await installStudioSkill(
              skillStore,
              SkillInstallRequestSchema.parse({ scope, name: input.name, source: 'agents' }),
            );
            const after = await skillNamed(input.name);
            return {
              path: `${AGENTS_SKILLS_ROOT}/${input.name}/SKILL.md`,
              moved: installed.sourceMovedTo !== null,
              symlinkedHosts: after.symlinkedHosts,
              ...studioReplyWarnings(
                installed.warnings,
                installed.warningCodes,
                'skill_no_targets',
              ),
            };
          }),
        ),
        resolveFork: skillsApi.resolveFork.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const resolved = await resolveStudioSkillFork(await store(context), {
              name: input.name,
              keep: input.keep,
            });
            return {
              skill: await skillNamed(input.name),
              trashEntries: resolved.trashEntryIds.map((trashEntryId) => ({ trashEntryId })),
              ...replyWarnings(resolved.warnings),
            };
          }),
        ),
        import: skillsApi.import.handler(
          answeringCreatedOrExisting(({ input, errors, context }) => {
            const { brainId: _brainId, ...request } = input;
            return runOperation(errors, async () => {
              const imported = await importStudioSkill(
                await creatorStore(context),
                transports,
                BrainSkillImportRequestSchema.parse({
                  ...request,
                  scope,
                  path: AGENTS_SKILLS_ROOT,
                }),
              );
              return {
                created: imported.created,
                answer: {
                  skill: await skillNamed(imported.name),
                  outcome: imported.created
                    ? ('created' as const)
                    : imported.alreadyImported
                      ? ('unchanged' as const)
                      : imported.linked === true
                        ? ('linked' as const)
                        : ('replaced' as const),
                  ...studioReplyWarnings(
                    imported.warnings,
                    imported.warningCodes,
                    'skill_source_not_recorded',
                  ),
                },
              };
            });
          }),
        ),
        reimport: skillsApi.reimport.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const { updated, source, warnings } = await reimportStudioSkill(
              await store(context),
              {
                scope,
                name: input.name,
                ...(input.summary === undefined ? {} : { summary: input.summary }),
              },
              transports,
            );
            return { updated, source, ...replyWarnings(warnings ?? []) };
          }),
        ),
        upstream: {
          get: skillsApi.upstream.get.handler(({ input, errors, context }) =>
            runOperation(errors, async () => {
              const { updated, source, localBody, upstreamBody } = await reimportStudioSkill(
                await store(context),
                { scope, name: input.name, dryRun: true },
                transports,
              );
              return {
                updateAvailable: updated,
                source,
                localBody: updated ? (localBody ?? null) : null,
                upstreamBody: updated ? (upstreamBody ?? null) : null,
              };
            }),
          ),
        },
        revert: skillsApi.revert.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const reverted = await revertImportedSkill(await store(context), {
              name: input.name,
              ...(input.summary === undefined ? {} : { summary: input.summary }),
            });
            return {
              restoredFiles: reverted.restoredFiles,
              ...replyWarnings(reverted.warnings ?? []),
            };
          }),
        ),
      },
    },
  });

  return { skills };
}
