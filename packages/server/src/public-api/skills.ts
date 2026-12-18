import {
  AGENTS_SKILLS_ROOT,
  publicTrashEntry,
  SkillInstallRequestSchema,
  SkillMoveRequestSchema,
  SkillPutRequestSchema,
} from '@inkeep/openknowledge-core';
import { replyWarnings } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import type { RawWriterId } from '../agent-id.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
} from '../brain-operation-error.ts';
import { principalDisplayName } from '../identity/principal-resolver.ts';
import type { SkillFetchTransports, WebsiteSkillTransport } from '../skills-marketplace/acquire.ts';
import type { SkillCatalog } from '../skills-served/catalog.ts';
import { BrainSkillImportRequestSchema } from '../skills-served/studio-api-contract.ts';
import type { StudioSkillProvenanceHost } from '../skills-served/studio-provenance.ts';
import {
  hostOf,
  listStudioSkillsNamed,
  readStudioSkillEntries,
} from '../skills-served/studio-reads.ts';
import type { LocalSkillHost, StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import { studioReplyWarnings } from '../skills-served/studio-warnings.ts';
import {
  deleteSkillCopy,
  duplicateStudioSkill,
  importStudioSkill,
  installStudioSkill,
  patchStudioSkill,
  putStudioSkill,
  reimportStudioSkill,
  renameStudioSkill,
  resolveStudioSkillFork,
  revertImportedSkill,
  skillCopyFolders,
} from '../skills-served/studio-writes.ts';
import type { CatalogTrash, NamespaceRepository } from '../storage/providers.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { answeringCreatedOrExisting, ifMatchFailed, requiresExistingTarget } from './handler.ts';
import { createKeyedChanges, type KeyedChanges } from './keyed-changes.ts';
import { runKeyedOperation } from './keyed-operation.ts';
import { localV1Routes } from './local-v1-routes.ts';
import {
  agentAttribution,
  creatorWriterId,
  requestWriterId,
  runOperation,
  type WriterContext,
} from './operations.ts';
import { skillNamePage } from './skill-list-page.ts';
import { type BrainSkillRecord, skillProperties, skillRecords } from './skill-records.ts';

export interface BrainSkillsPublicApiOptions extends BrainFamilyOptions {
  readonly catalog?: SkillCatalog;
  readonly stores?: StudioSkillStoreFor;
  readonly fetch?: typeof fetch;
  readonly websiteTransport: WebsiteSkillTransport;
  readonly localSkills?: LocalSkillHost;
  readonly skillProvenance?: StudioSkillProvenanceHost;
  readonly catalogTrash?: Pick<CatalogTrash, 'list'>;
  readonly namespace?: Pick<NamespaceRepository, 'fileById' | 'fileAtPath'>;
  readonly keyedChanges?: KeyedChanges;
}

const scope = 'project' as const;

type StoreContext = WriterContext;

export function createBrainSkillsPublicApi(options: BrainSkillsPublicApiOptions) {
  const family = brainFamily(options, { resource: 'brain' });
  const keyedChanges = options.keyedChanges ?? createKeyedChanges();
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
  const copyFolderOf = async (folderId: string) => {
    if (options.namespace === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not keep file IDs.');
    const found = await options.namespace.fileById('folder', folderId);
    return found === undefined ? undefined : { folder: found.path, id: found.id };
  };
  const forkedRefusal = async (
    name: string,
    folders: readonly string[],
    outcome: string,
    retry = 'Name one with folderId from copies.',
  ) => {
    const namespace = options.namespace;
    const rows =
      namespace === undefined
        ? []
        : await Promise.all(folders.map((folder) => namespace.fileAtPath('folder', folder)));
    const copies = rows.flatMap((row) =>
      row === undefined ? [] : [{ path: `${row.path}/SKILL.md`, folderId: row.id }],
    );
    return new BrainOperationError({
      status: 409,
      type: 'urn:openknowledge:error:skill-forked',
      title: `${name} has more than one copy, so nothing was ${outcome}. ${retry}`,
      ...(copies.length === 0 ? {} : { options: { extensions: { copies } } }),
    });
  };
  const onlyCopyOf = async (skills: SkillCatalog, name: string) => {
    if (options.namespace === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not keep file IDs.');
    const folders = await skillCopyFolders(skills, name);
    if (folders.length > 1) throw await forkedRefusal(name, folders, 'deleted');
    const [only] = folders;
    if (only === undefined) return undefined;
    const found = await options.namespace.fileAtPath('folder', only);
    return found === undefined ? undefined : { folder: found.path, id: found.id };
  };
  const copyFor = async (folderId: string | undefined): Promise<string | undefined> => {
    if (folderId === undefined) return undefined;
    const copy = await copyFolderOf(folderId);
    if (copy === undefined)
      throw operationProblem(404, 'not-found', 'That folder holds no copy of the skill.');
    return copy.folder;
  };
  const inCopy = (folder: string | undefined) => (folder === undefined ? {} : { folder });
  const folderIdAt = async (path: string) => {
    if (options.namespace === undefined) return null;
    const folder = path.replace(/\/SKILL\.md$/, '');
    const row = await options.namespace.fileAtPath('folder', folder);
    return row?.path === folder ? row.id : null;
  };
  const withForkFolderIds = (records: BrainSkillRecord[]) =>
    Promise.all(
      records.map(async (record) => {
        if (record.forks.length === 0) return record;
        const forks = await Promise.all(
          record.forks.map(async (fork) => ({ ...fork, folderId: await folderIdAt(fork.path) })),
        );
        const unmoved = (await folderIdAt(record.path)) !== null;
        return {
          ...record,
          forks: unmoved ? forks : forks.map((fork) => ({ ...fork, folderId: null })),
        };
      }),
    );
  const named = async (
    name: string,
    folder?: string,
    includeContent?: boolean,
    signal?: AbortSignal,
  ) => {
    const skills = catalog();
    const entries = await readStudioSkillEntries(
      skills,
      { name, scope, ...inCopy(folder) },
      listOptions(skills, includeContent, signal),
    );
    return (await withForkFolderIds(skillRecords(entries)))[0];
  };
  const trashEntriesOf = async (ids: readonly string[]) => {
    if (ids.length === 0 || options.catalogTrash === undefined) return [];
    const entries = new Map((await options.catalogTrash.list()).map((entry) => [entry.id, entry]));
    return ids.flatMap((id) => {
      const entry = entries.get(id);
      return entry === undefined ? [] : [publicTrashEntry(entry)];
    });
  };
  const readSkill = async (
    name: string,
    folder?: string,
    includeContent?: boolean,
    signal?: AbortSignal,
  ): Promise<BrainSkillRecord> => {
    const skill = await named(name, folder, includeContent, signal);
    if (skill === undefined) throw operationProblem(404, 'not-found', 'Skill not found.');
    return skill;
  };
  const afterCommit = async <T>(
    read: () => Promise<T>,
    report: Readonly<Record<string, unknown>> = {},
  ): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw new CommittedChangeError(error, 'answer', report);
    }
  };
  const writtenSkill = (name: string, folder?: string) =>
    afterCommit(() => readSkill(name, folder));

  const skillsApi = implement(localV1Routes.skills.contract)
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
              (await withForkFolderIds(skillRecords(listed.skills))).map((skill) => [
                skill.name,
                skill,
              ]),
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
          runOperation(errors, async () =>
            readSkill(input.name, await copyFor(input.folderId), input.includeContent, signal),
          ),
        ),
        replace: skillsApi.replace.handler(
          answeringCreatedOrExisting(({ input, errors, context, signal }) =>
            runOperation(errors, async () => {
              const {
                name: _name,
                description,
                ...other
              } = skillProperties(input.name, input.frontmatter);
              const skillStore = await store(context);
              const folder = await copyFor(input.folderId);
              const put = await putStudioSkill(
                skillStore,
                {
                  ...inCopy(folder),
                  ...SkillPutRequestSchema.parse({
                    scope,
                    name: input.name,
                    frontmatter: { name: input.name, description },
                    body: input.body,
                    summary: input.summary,
                  }),
                  createOnly: input.createOnly,
                  ...(requiresExistingTarget(signal) && { ifMissing: ifMatchFailed }),
                },
                other,
              );
              return {
                created: put.created,
                answer: {
                  ...(await writtenSkill(input.name, folder)),
                  ...studioReplyWarnings(put.warnings, put.warningCodes, 'skill_body_too_long'),
                },
              };
            }),
          ),
        ),
        update: skillsApi.update.handler(({ input, errors, context, signal }) =>
          runOperation(errors, async () => {
            const frontmatter = skillProperties(input.name, input.frontmatter ?? {});
            const skillStore = await store(context);
            const folder = await copyFor(input.folderId);
            const updated = await patchStudioSkill(skillStore, {
              ...inCopy(folder),
              name: input.name,
              frontmatter,
              body: input.body,
              listChanges: input.listChanges,
              summary: input.summary,
              ...(requiresExistingTarget(signal) && { ifMissing: ifMatchFailed }),
            });
            return {
              ...(await writtenSkill(input.name, folder)),
              ...studioReplyWarnings(updated.warnings, updated.warningCodes, 'skill_body_too_long'),
            };
          }),
        ),
        delete: skillsApi.delete.handler(({ input, errors, context, signal }) =>
          runOperation(errors, async () => {
            const { name } = input.params;
            const skillStore = await store(context);
            const copy =
              input.query.folderId === undefined
                ? await onlyCopyOf(skillStore.catalog, name)
                : await copyFolderOf(input.query.folderId);
            const skill = options.catalog && copy ? await named(name, copy.folder) : undefined;
            const { existed, deletion, keptWarnings } = await deleteSkillCopy(
              skillStore,
              name,
              copy,
              requiresExistingTarget(signal) ? ifMatchFailed : undefined,
            );
            return {
              existed,
              skill: existed ? (skill ?? null) : null,
              trashEntry:
                deletion?.trashEntry === undefined ? null : publicTrashEntry(deletion.trashEntry),
              ...studioReplyWarnings(keptWarnings, [], 'skill_copy_kept'),
            };
          }),
        ),
        rename: skillsApi.rename.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const skillStore = await store(context);
            await readSkill(input.name);
            const folder = await copyFor(input.folderId);
            const moved = await renameStudioSkill(
              skillStore,
              SkillMoveRequestSchema.parse({ scope, fromName: input.name, toName: input.toName }),
              { preferredFolderOnly: true, ...inCopy(folder) },
            );
            return {
              ...(await writtenSkill(input.toName)),
              ...replyWarnings(moved.warnings),
            };
          }),
        ),
        duplicate: skillsApi.duplicate.handler(({ input, errors, context }) =>
          runKeyedOperation(
            keyedChanges,
            { operation: 'brains_skills_duplicate', input, context },
            errors,
            () =>
              runOperation(errors, async () => {
                const skillStore = await creatorStore(context);
                await duplicateStudioSkill(skillStore, {
                  ...inCopy(await copyFor(input.folderId)),
                  scope,
                  name: input.name,
                  toName: input.toName,
                });
                return writtenSkill(input.toName);
              }),
          ),
        ),
        moveToAgents: skillsApi.moveToAgents.handler(({ input, errors, context }) =>
          runOperation(errors, async () => {
            const skillStore = await store(context);
            const before = await readSkill(input.name);
            if (before.forks.length > 0)
              throw await forkedRefusal(
                input.name,
                await skillCopyFolders(skillStore.catalog, input.name),
                'moved',
                'Keep one with brains_skills_resolveFork, passing its folderId from copies.',
              );
            const installed = await installStudioSkill(
              skillStore,
              SkillInstallRequestSchema.parse({ scope, name: input.name, source: 'agents' }),
            );
            return {
              ...(await writtenSkill(input.name)),
              moved: installed.sourceMovedTo !== null,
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
            const skillStore = await store(context);
            const kept = await copyFolderOf(input.folderId);
            const copies = await skillCopyFolders(skillStore.catalog, input.name);
            const keep =
              kept === undefined || !copies.includes(kept.folder) ? undefined : hostOf(kept.folder);
            if (keep === undefined)
              throw operationProblem(404, 'not-found', 'That folder holds no copy of the skill.');
            const resolved = await resolveStudioSkillFork(skillStore, {
              name: input.name,
              keep,
            });
            const report = { trashEntryIds: resolved.trashEntryIds };
            return {
              ...(await afterCommit(() => readSkill(input.name), report)),
              trashEntries: await afterCommit(() => trashEntriesOf(resolved.trashEntryIds), report),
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
                  ...(await writtenSkill(imported.name)),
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
            const { name } = input.params;
            const summary = input.body?.summary;
            const skillStore = await store(context);
            const folder = await copyFor(input.body?.folderId);
            const { updated, source, warnings } = await reimportStudioSkill(
              skillStore,
              {
                ...inCopy(folder),
                scope,
                name,
                ...(summary === undefined ? {} : { summary }),
              },
              transports,
            );
            return {
              ...(await writtenSkill(name, folder)),
              updated,
              source,
              ...replyWarnings(warnings ?? []),
            };
          }),
        ),
        upstream: {
          get: skillsApi.upstream.get.handler(({ input, errors, context }) =>
            runOperation(errors, async () => {
              const { updated, source, localBody, upstreamBody } = await reimportStudioSkill(
                await store(context),
                { scope, name: input.name, ...inCopy(await copyFor(input.folderId)), dryRun: true },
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
            const { name } = input.params;
            const summary = input.body?.summary;
            const skillStore = await store(context);
            const folder = await copyFor(input.body?.folderId);
            const reverted = await revertImportedSkill(skillStore, {
              ...inCopy(folder),
              name,
              ...(summary === undefined ? {} : { summary }),
            });
            return {
              ...(await writtenSkill(name, folder)),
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
