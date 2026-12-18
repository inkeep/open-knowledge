import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import {
  type AcpRegistry,
  AcpThreadManager,
  type AcpThreadManagerOptions,
  type AgentFileClaims,
  acpWriter,
  buildOpenKnowledgeMcpStdioCommand,
  collectServerHostSnapshot,
  getLogger,
  type ServerProbeOptions,
  testAgentsFileFromEnv,
  type WriteAdmission,
  writeDocumentThroughEdit,
} from '@inkeep/openknowledge-server';
import type { LocalFolderBrain } from './local-folder.ts';

export interface FolderAgentThreadOptions
  extends Pick<
    AcpThreadManagerOptions,
    | 'probeHarnessManagedMcpEntry'
    | 'probePiAcpBridge'
    | 'ensurePiAcpBridge'
    | 'terminalAuthAvailable'
    | 'testAgentsFile'
  > {
  readonly localOpCliArgs?: readonly string[];
  readonly resolveIntegration?: ServerProbeOptions['resolve'];
  readonly globalDir?: string;
  readonly registry?: AcpRegistry;
}

export interface ListenerAddress {
  readonly url: string;
  readonly port: number;
}

interface FolderAgentThreadBrain {
  readonly lockDir: string;
  readonly localPrincipal: Pick<LocalFolderBrain['localPrincipal'], 'id'>;
  readonly brainOpen?: WriteAdmission;
  readonly agentFileClaims?: AgentFileClaims;
  readonly runtime: Pick<
    LocalFolderBrain['runtime'],
    'application' | 'agentPresence' | 'resolveEmbed'
  >;
  readonly localBrain: {
    readonly project: {
      readonly folder: string;
      readonly filter: Pick<
        LocalFolderBrain['localBrain']['project']['filter'],
        'isExcluded' | 'isPathIgnored'
      >;
    };
  };
}

export function createFolderAgentThreads(
  brain: FolderAgentThreadBrain,
  address: () => ListenerAddress,
  options: FolderAgentThreadOptions & { readonly registry: AcpRegistry },
): AcpThreadManager {
  const log = getLogger('acp-threads');
  const { lockDir, localBrain, runtime, brainOpen, localPrincipal } = brain;
  const { application } = runtime;
  const { filter, folder } = localBrain.project;
  return new AcpThreadManager({
    attachmentSources: 'project',
    contentDir: folder,
    localDir: lockDir,
    globalDir: options.globalDir ?? openKnowledgeUserHomeDir(),
    registry: options.registry,
    sessionManager: application.sessionManager,
    agentPresenceBroadcaster: runtime.agentPresence,
    presenceOwner: localPrincipal.id,
    ...(brain.agentFileClaims === undefined ? {} : { agentFileClaims: brain.agentFileClaims }),
    resolveEmbed: runtime.resolveEmbed,
    isExcludedPath: (rel) => filter.isExcluded(rel),
    isIgnoredPath: (rel) => filter.isPathIgnored(rel),
    readDocText: async (path) => {
      const read = await application.documentReadService.readDoc(path);
      return read.ok ? read.content : null;
    },
    createMissingDocument: (path, { actor, session, threadId, agentId }) =>
      application.createMissingDocument(path, {
        actor,
        session,
        summary: undefined,
        writer: acpWriter(localPrincipal.id, { threadId, agentId }),
      }),
    writeDocument: (write) =>
      writeDocumentThroughEdit(
        application.editDocumentWithSource,
        write,
        acpWriter(localPrincipal.id, { threadId: write.threadId, agentId: write.clientName }),
      ),
    getServerUrl: () => address().url,
    getMcpStdioCommand: () =>
      buildOpenKnowledgeMcpStdioCommand(options.localOpCliArgs, address().port, { log }),
    probeHarnessManagedMcpEntry: options.probeHarnessManagedMcpEntry,
    probePiAcpBridge: options.probePiAcpBridge,
    ensurePiAcpBridge: options.ensurePiAcpBridge,
    terminalAuthAvailable: options.terminalAuthAvailable === true,
    testAgentsFile:
      options.testAgentsFile ??
      testAgentsFileFromEnv(process.env, (message) =>
        log.warn({ reason: 'outside-test-sandbox' }, message),
      ),
    hostSnapshot: () =>
      collectServerHostSnapshot({ env: 'local_web', resolve: options.resolveIntegration }),
    ...(brainOpen === undefined ? {} : { writeAdmission: brainOpen }),
    warmAgentLaunches: true,
    log,
  });
}
