import type { EditorId, SkillsInstalledSuccess } from '@inkeep/openknowledge-core';
import type { RawWriterId } from '../agent-id.ts';
import type { ExecCallOutcome, ExecCallRequest } from '../bash/exec-call.ts';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { directoryScopeOf } from '../cc1-broadcast.ts';
import type { DocMutationAttribution, WriterActor } from '../storage/providers.ts';
import type { LocalSkillImports } from './local-skill-sources.ts';
import { studioSkillDocuments } from './studio-documents.ts';
import type { StudioSkillProvenanceHost } from './studio-provenance.ts';
import type {
  SkillBaselineRecorder,
  SkillBaselineRequest,
  StudioSkillLinks,
  StudioSkillStore,
} from './studio-writes.ts';

export interface LocalSkillHost {
  readonly installableEditors: () => readonly EditorId[];
  readonly hubOffered: () => boolean;
  readonly configuredTargets: () => readonly EditorId[];
  readonly installedSkills: (served: ReadonlySet<string>) => SkillsInstalledSuccess;
  readonly diskSkillMd: (folder: string) => string | undefined;
}

export interface StudioSkillHost {
  readonly writeSkillAsset?: (request: {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly principalId: string;
    readonly attribution: Pick<DocMutationAttribution, 'actor' | 'session' | 'writer'> & {
      readonly onBehalfOf: string | null;
    };
    readonly authorized: () => boolean;
    readonly actionAccess?: BrainActionAccess;
  }) => Promise<void>;
  readonly settleProjection?: () => Promise<boolean>;
  readonly runSkillCommand?: (request: ExecCallRequest) => Promise<ExecCallOutcome>;
  readonly readStoredHead?: StudioSkillStore['readStoredHead'];
  readonly exclusiveSkillWrite?: StudioSkillStore['exclusive'];
  readonly skillCopies?: StudioSkillStore['copies'];
  readonly localSkills?: LocalSkillHost;
  readonly skillProvenance?: StudioSkillProvenanceHost;
  readonly localSkillImports?: LocalSkillImports;
  readonly recordSkillBaseline?: SkillBaselineRecorder;
  readonly readSkillBaseline?: StudioSkillStore['readBaseline'];
}

interface StudioSkillWriter {
  readonly id: string;
  readonly refusalHandler: string;
  readonly session?: string;
  readonly suppliedWriterId?: RawWriterId;
  readonly onBehalfOf?: string;
  readonly displayName?: string;
  readonly actionAccess?: BrainActionAccess;
  readonly writer?: WriterActor;
}

export type StudioSkillStoreFor = (writer: StudioSkillWriter) => StudioSkillStore;

export function studioSkillStores(
  application: BrainApplication,
  host: StudioSkillHost,
): StudioSkillStoreFor | undefined {
  const catalog = application.skills;
  const { runSkillCommand, readStoredHead, skillCopies: copies, recordSkillBaseline } = host;
  if (!catalog || !runSkillCommand || !readStoredHead) return undefined;
  const documentPaths = () =>
    (application.docRegistry.catalogSnapshot?.() ?? []).map((entry) => entry.path);
  return ({
    id,
    refusalHandler,
    session = crypto.randomUUID(),
    suppliedWriterId,
    onBehalfOf,
    displayName,
    actionAccess,
    writer,
  }) => {
    const written = writer === undefined ? {} : { writer };
    const linkAttribution = (summary: string) => ({
      actor: id,
      session,
      summary,
      ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
      ...written,
    });
    return {
      catalog,
      paths: () => [
        ...documentPaths(),
        ...application.docRegistry
          .folderGraph()
          .flatMap((folder) => (folder.assets ?? []).map((asset) => asset.path)),
        ...application.docRegistry.folderGraph().map((folder) => folder.path),
      ],
      documentPaths,
      folderPaths: () => application.docRegistry.folderGraph().map((folder) => folder.path),
      ...(host.writeSkillAsset === undefined
        ? {}
        : {
            writeSkillAsset: async (path: string, bytes: Uint8Array) => {
              const authority = await actionAccess?.require();
              await host.writeSkillAsset?.({
                path,
                bytes,
                principalId: onBehalfOf ?? id,
                attribution: {
                  actor: id,
                  session,
                  onBehalfOf: onBehalfOf ?? null,
                  ...written,
                },
                actionAccess,
                authorized: () => {
                  try {
                    authority?.assertCurrent();
                    return true;
                  } catch {
                    return false;
                  }
                },
              });
            },
          }),
      ...(host.settleProjection === undefined ? {} : { settleProjection: host.settleProjection }),
      readStoredHead,
      historyEntries: async (doc) =>
        (await application.historyStore.listHistory({ doc, limit: 1, offset: 0 })).total,
      run: (command, summary, preconditions) =>
        runSkillCommand({
          actionAccess,
          command,
          session,
          suppliedWriterId,
          attribution: {
            actor: id,
            summary,
            ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
            ...written,
          },
          deletes: 'none',
          ...preconditions,
        }),
      documents: studioSkillDocuments(
        actionAccess
          ? { ...application.forActions(actionAccess), docRegistry: application.docRegistry }
          : application,
        {
          actor: id,
          session,
          refusalHandler,
          ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
          ...(displayName === undefined ? {} : { displayName }),
          ...(suppliedWriterId === undefined ? {} : { suppliedWriterId }),
          ...written,
        },
      ),
      exclusive: host.exclusiveSkillWrite ?? ((write) => write()),
      ...(host.localSkills === undefined ? {} : { local: host.localSkills }),
      ...(recordSkillBaseline === undefined
        ? {}
        : {
            recordBaseline: (request: SkillBaselineRequest) =>
              recordSkillBaseline({
                ...request,
                store: { catalog, readStoredHead },
                createdBy: id,
                ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
              }),
          }),
      ...(host.readSkillBaseline === undefined ? {} : { readBaseline: host.readSkillBaseline }),
      ...(application.docRegistry.createSymlink !== undefined &&
      application.docRegistry.removeSymlink !== undefined
        ? { links: skillLinks(application, linkAttribution, actionAccess) }
        : {}),
      copies: copies && {
        record: async (skillName, copyPaths) =>
          copies.record(skillName, copyPaths, await actionAccess?.require()),
        forget: async (skillName, copyPaths) =>
          copies.forget(skillName, copyPaths, await actionAccess?.require()),
        ...(copies.placements === undefined
          ? {}
          : { placements: () => copies.placements?.() ?? Promise.resolve([]) }),
      },
      ...(host.skillProvenance === undefined
        ? {}
        : {
            provenance: host.skillProvenance.forStore({
              catalog,
              readStoredHead,
              importedBy: onBehalfOf ?? id,
              authority: async () => actionAccess?.require(),
            }),
          }),
      ...(host.localSkillImports === undefined ? {} : { localImports: host.localSkillImports }),
    };
  };
}

function skillLinks(
  application: BrainApplication,
  attribution: (summary: string) => DocMutationAttribution,
  actionAccess: BrainActionAccess | undefined,
): StudioSkillLinks {
  const registry = application.docRegistry;
  const changed = <T extends { readonly ok: boolean }>(
    paths: readonly string[],
    outcome: T | undefined,
  ): T | undefined => {
    if (outcome?.ok === true) application.signal('files', directoryScopeOf(paths));
    return outcome;
  };
  return {
    create: async (path, target, summary) => {
      const created = changed(
        [path],
        await registry.createSymlink?.({
          path,
          target,
          attribution: attribution(summary),
          authority: await actionAccess?.require(),
          origin: 'install',
        }),
      );
      return created === undefined || created.ok ? undefined : created.reason;
    },
    remove: async (path, summary) =>
      changed(
        [path],
        await registry.removeSymlink?.({
          path,
          attribution: attribution(summary),
          authority: await actionAccess?.require(),
          origin: 'install',
        }),
      )?.ok === true,
    list: () => registry.listSymlinks?.() ?? [],
    real: (path) => registry.resolveLinkedPath?.(path),
    rename: async (from, to, summary) => {
      const renamed = changed(
        [from, to],
        await registry.renameSymlink?.({
          from,
          to,
          attribution: attribution(summary),
          authority: await actionAccess?.require(),
          origin: 'studio',
        }),
      );
      return renamed === undefined || renamed.ok ? undefined : renamed.reason;
    },
    repoint: async (path, target, summary) => {
      const repointed = changed(
        [path],
        await registry.repointSymlink?.({
          path,
          target,
          attribution: attribution(summary),
          authority: await actionAccess?.require(),
          origin: 'studio',
        }),
      );
      return repointed === undefined || repointed.ok ? undefined : repointed.reason;
    },
  };
}
