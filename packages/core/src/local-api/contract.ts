import { procedure } from '../public-api/define.ts';
import { withErrorTypes } from '../public-api/errors/contract-error-types.ts';
import { ClientLogsRequestSchema, ClientLogsSuccessSchema } from '../schemas/api/client-logs.ts';
import {
  MetricsAgentEffectsSuccessSchema,
  MetricsAgentPresenceSuccessSchema,
  MetricsReconciliationSuccessSchema,
  MetricsWatcherRecentSuccessSchema,
} from '../schemas/api/metrics.ts';
import { getLocalAccount } from './account.ts';
import { localServer } from './admission.ts';
import { localAgentsContract } from './agents.ts';
import { localBrainOpenContract } from './brain-open.ts';
import { deleteLocalBrain, getLocalBrain, listLocalBrains } from './brains.ts';
import { getLocalCloudRelease } from './cloud-release.ts';
import { getLocalCloudSlideSource } from './cloud-slide-source.ts';
import { localCommentsContract } from './comments.ts';
import {
  getLocalDeviceBrainSettings,
  updateLocalDeviceBrainSettings,
} from './device-brain-settings.ts';
import { getLocalDeviceSettings, updateLocalDeviceSettings } from './device-settings.ts';
import { localDeviceDetectedSkillsContract, localDeviceSkillsContract } from './device-skills.ts';
import { localDocNoticesContract, localDocumentsContract } from './documents.ts';
import { mergeOperationFamilies } from './families.ts';
import { localFolderSyncContract } from './folder-sync.ts';
import { getLocalMySettings, updateLocalMySettings } from './me-settings.ts';
import {
  createLocalMySettingsTheme,
  deleteLocalMySettingsTheme,
  getLocalMySettingsTheme,
  listLocalMySettingsThemes,
  replaceLocalMySettingsTheme,
} from './me-settings-themes.ts';
import { updateServerDiagnostics } from './server-diagnostics.ts';
import { retireLocalServer } from './server-retire.ts';
import { localDetectedSkillsContract, localMachineSkillsContract } from './skills.ts';
import { getLocalStartAtLogin, updateLocalStartAtLogin } from './start-at-login.ts';

const getReconciliationMetrics = procedure(
  {
    method: 'GET',
    path: '/v1/local/metrics/reconciliation',
    operationId: 'local_metrics_reconciliation_get',
    summary: 'Read reconciliation counters',
    description:
      'Returns counters for reconciliation, persistence, collaboration and agent writes since startup. New releases may add counters.',
    tags: ['Metrics'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'read' },
).output(MetricsReconciliationSuccessSchema);

const getAgentPresenceMetrics = procedure(
  {
    method: 'GET',
    path: '/v1/local/metrics/agent-presence',
    operationId: 'local_metrics_agentPresence_get',
    summary: 'Read agent presence',
    description: 'Lists active agents by ID. Inactive agents disappear after a timeout.',
    tags: ['Metrics'],
  },
  { permission: localServer('loopback'), stability: 'stable', effect: 'read' },
).output(MetricsAgentPresenceSuccessSchema);

const getAgentEffectsMetrics = procedure(
  {
    method: 'GET',
    path: '/v1/local/metrics/agent-effects',
    operationId: 'local_metrics_agentEffects_get',
    summary: 'Read recent agent edits',
    description:
      'Lists recent agent edits for each loaded document, oldest first. Includes the number of characters inserted and deleted.',
    tags: ['Metrics'],
  },
  { permission: localServer('loopback'), stability: 'stable', effect: 'read' },
).output(MetricsAgentEffectsSuccessSchema);

const getWatcherDecisionMetrics = procedure(
  {
    method: 'GET',
    path: '/v1/local/metrics/watcher-decisions',
    operationId: 'local_metrics_watcherDecisions_get',
    summary: 'Read recent file-watcher decisions',
    description: 'Lists recent file watcher decisions about changes on disk, oldest first.',
    tags: ['Metrics'],
  },
  { permission: localServer('loopback'), stability: 'stable', effect: 'read' },
).output(MetricsWatcherRecentSuccessSchema);

const submitClientLogs = procedure(
  {
    method: 'POST',
    path: '/v1/local/client-logs/submit',
    operationId: 'local_clientLogs_submit',
    summary: 'Record browser console logs',
    description:
      'Adds a batch of browser console entries to the server log, including the number dropped since the last batch. Retrying logs the same entries again.',
    tags: ['Client logs'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
)
  .input(ClientLogsRequestSchema)
  .output(ClientLogsSuccessSchema);

export const localServerContract = withErrorTypes({
  server: { retire: retireLocalServer, diagnostics: { replace: updateServerDiagnostics } },
  metrics: {
    reconciliation: { get: getReconciliationMetrics },
    agentPresence: { get: getAgentPresenceMetrics },
    agentEffects: { get: getAgentEffectsMetrics },
    watcherDecisions: { get: getWatcherDecisionMetrics },
  },
  clientLogs: { submit: submitClientLogs },
  comments: localCommentsContract,
  docNotices: localDocNoticesContract,
  documents: localDocumentsContract,
  folderSync: localFolderSyncContract,
  brainOpen: localBrainOpenContract,
  agents: localAgentsContract,
  skills: localMachineSkillsContract,
  detectedSkills: localDetectedSkillsContract,
});

export type LocalEndpointContract = {
  account: { get: typeof getLocalAccount };
  brains: {
    list: typeof listLocalBrains;
    get: typeof getLocalBrain;
    delete: typeof deleteLocalBrain;
  };
  cloudRelease: { get: typeof getLocalCloudRelease };
  cloudSlideSource: { get: typeof getLocalCloudSlideSource };
  device: {
    settings: { get: typeof getLocalDeviceSettings; update: typeof updateLocalDeviceSettings };
    startAtLogin: { get: typeof getLocalStartAtLogin; replace: typeof updateLocalStartAtLogin };
    brains: {
      settings: {
        get: typeof getLocalDeviceBrainSettings;
        update: typeof updateLocalDeviceBrainSettings;
      };
    };
    skills: typeof localDeviceSkillsContract;
    detectedSkills: typeof localDeviceDetectedSkillsContract;
  };
  me: {
    settings: {
      get: typeof getLocalMySettings;
      update: typeof updateLocalMySettings;
      themes: {
        list: typeof listLocalMySettingsThemes;
        get: typeof getLocalMySettingsTheme;
        create: typeof createLocalMySettingsTheme;
        replace: typeof replaceLocalMySettingsTheme;
        delete: typeof deleteLocalMySettingsTheme;
      };
    };
  };
};

export const localEndpointContract = withErrorTypes<LocalEndpointContract>({
  account: { get: getLocalAccount },
  brains: { list: listLocalBrains, get: getLocalBrain, delete: deleteLocalBrain },
  cloudRelease: { get: getLocalCloudRelease },
  cloudSlideSource: { get: getLocalCloudSlideSource },
  device: {
    settings: { get: getLocalDeviceSettings, update: updateLocalDeviceSettings },
    startAtLogin: { get: getLocalStartAtLogin, replace: updateLocalStartAtLogin },
    brains: {
      settings: { get: getLocalDeviceBrainSettings, update: updateLocalDeviceBrainSettings },
    },
    skills: localDeviceSkillsContract,
    detectedSkills: localDeviceDetectedSkillsContract,
  },
  me: {
    settings: {
      get: getLocalMySettings,
      update: updateLocalMySettings,
      themes: {
        list: listLocalMySettingsThemes,
        get: getLocalMySettingsTheme,
        create: createLocalMySettingsTheme,
        replace: replaceLocalMySettingsTheme,
        delete: deleteLocalMySettingsTheme,
      },
    },
  },
});

export const localApiContract = mergeOperationFamilies(localServerContract, localEndpointContract);

export type LocalApiContract = typeof localApiContract;
