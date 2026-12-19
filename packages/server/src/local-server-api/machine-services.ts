import { homedir } from 'node:os';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures, type Warning } from '@inkeep/openknowledge-core/public-api';
import { createAcpHarnessAvailabilityProbe } from '../acp/harness-availability.ts';
import { type AcpRegistry, testAgentsFileFromEnv } from '../acp/registry.ts';
import type { AgentRegistryHostSeam } from '../agent-registry-apply.ts';
import { createInstalledAgentsProbe, createOsProbe } from '../handoff-api.ts';
import { STORE_BACKED_OPERATIONS } from '../local-server-api.ts';
import type { PinoLogger } from '../logger.ts';
import type { MachineSkillCatalog } from '../machine-skill-catalog.ts';
import type { LocalPrincipal } from '../principal.ts';
import type { StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import type { SkillImportRecordStore } from '../storage/providers.ts';
import type { LocalAgentsApiDeps } from './agents.ts';
import { createExternalSkillProcedures } from './external-skill-procedures.ts';
import { createMachineSkillProcedures } from './machine-skill-procedures.ts';
import type { LocalSkillsApiDeps } from './skills.ts';

export const MACHINE_STORE_BACKED_OPERATIONS: ReadonlySet<string> = new Set([
  ...STORE_BACKED_OPERATIONS,
  'local_skills_openExternal',
]);

export const MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES: ReadonlySet<string> = new Set([
  ...MACHINE_STORE_BACKED_OPERATIONS,
  ...[localApiContract.skills, localApiContract.detectedSkills].flatMap((family) =>
    listPublicApiProcedures(family).map(({ route }) => route.operationId),
  ),
]);

export const SKILL_WRITE_NOT_YET_VISIBLE_WARNING =
  'The change was saved, but the brain had not finished storing it when this answer was sent, so a read made straight away can still show the earlier content.';

type SettledSkillWrites = Partial<Pick<LocalSkillsApiDeps, 'moveScope'>>;

export function settleSkillWrites<Writes extends SettledSkillWrites>(
  writes: Writes,
  settle: () => Promise<boolean>,
): Writes {
  const settled =
    <Args extends unknown[], Output extends { readonly warnings?: readonly Warning[] }>(
      write: (...args: Args) => Promise<Output>,
    ) =>
    async (...args: Args): Promise<Output> => {
      const output = await write(...args);
      if (await settle()) return output;
      return {
        ...output,
        warnings: [
          ...(output.warnings ?? []),
          { code: 'skill_write_not_yet_visible', detail: SKILL_WRITE_NOT_YET_VISIBLE_WARNING },
        ],
      };
    };
  return {
    ...writes,
    ...(writes.moveScope === undefined ? {} : { moveScope: settled(writes.moveScope) }),
  };
}

export interface LocalMachineServicesOptions {
  readonly contentDir: string;
  readonly projectDir: string;
  readonly homeDirOverride?: string;
  readonly log: PinoLogger;
  readonly acpRegistry: AcpRegistry;
  readonly getPrincipal: () => LocalPrincipal | null;
  readonly agentIntegrations?: AgentRegistryHostSeam;
  readonly machineSkills: MachineSkillCatalog;
  brainDocumentId(relPath: string): string | undefined;
  readonly skillStores?: StudioSkillStoreFor;
  readonly skillImports?: SkillImportRecordStore;
  readonly settleStoreWrites?: () => Promise<boolean>;
}

export interface LocalMachineServices {
  readonly agents: LocalAgentsApiDeps;
  readonly skills: Pick<LocalSkillsApiDeps, 'editExternal'> &
    Partial<Pick<LocalSkillsApiDeps, 'moveScope' | 'detected'>>;
  readonly storeBackedOperations: ReadonlySet<string>;
}

export function createLocalMachineServices(
  options: LocalMachineServicesOptions,
): LocalMachineServices {
  const { contentDir, projectDir: brainDir, homeDirOverride, log } = options;
  const skillsHome = homeDirOverride ?? homedir();
  const { machineSkills } = options;
  if (machineSkills.home !== skillsHome)
    throw new Error('The machine services and their skill catalog name different homes');
  const machineSkillProcedures = createMachineSkillProcedures({
    projectDir: brainDir,
    contentDir,
    machineSkills,
    getPrincipal: options.getPrincipal,
    log,
    ...(options.skillStores === undefined ? {} : { skillStores: options.skillStores }),
    ...(options.skillImports === undefined ? {} : { skillImports: options.skillImports }),
  });
  const skillProcedures =
    options.settleStoreWrites === undefined
      ? machineSkillProcedures
      : settleSkillWrites(machineSkillProcedures, options.settleStoreWrites);
  const storeBackedOperations =
    options.skillStores === undefined
      ? MACHINE_STORE_BACKED_OPERATIONS
      : MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES;
  return {
    agents: {
      log,
      contentDir,
      getPrincipal: options.getPrincipal,
      acpRegistry: options.acpRegistry,
      testAgentsFile: testAgentsFileFromEnv(process.env, (message) =>
        log.warn({ reason: 'outside-test-sandbox' }, message),
      ),
      acpHarnessAvailability: createAcpHarnessAvailabilityProbe(),
      installedAgentsCache: createInstalledAgentsProbe({
        probe: createOsProbe(process.platform),
      }),
      agentIntegrations: options.agentIntegrations,
    },
    skills: {
      ...skillProcedures,
      ...createExternalSkillProcedures({ contentDir, documentId: options.brainDocumentId }),
    },
    storeBackedOperations,
  };
}
