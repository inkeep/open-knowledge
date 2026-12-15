import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import type { Page } from '@playwright/test';

export const SETTINGS_AGENT_ID = 'settings-echo';
export const SETTINGS_AGENT_NAME = 'Settings Echo';

const CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default (recommended)', description: 'Opus for work' },
      { value: 'opus', name: 'Opus', description: 'Opus for work' },
      { value: 'haiku', name: 'Haiku', description: 'Haiku for quick answers' },
    ],
  },
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
];

export interface SettingsAgentSession {
  readonly values?: Readonly<Record<string, string>>;
  readonly modes?: {
    readonly currentModeId: string;
    readonly availableModes: readonly { readonly id: string; readonly name: string }[];
  };
}

export interface SeededSettingsAgent {
  readonly agentsFile: string;
  readonly prompts: string;
}

export function seedSettingsAgent(
  agentDefinitionsDir: string,
  scriptDir: string,
  session: SettingsAgentSession,
): SeededSettingsAgent {
  mkdirSync(agentDefinitionsDir, { recursive: true });
  writeFileSync(join(agentDefinitionsDir, LOCAL_HOST_SANDBOX_MARKER), '');
  mkdirSync(scriptDir, { recursive: true });
  const script = join(scriptDir, 'settings-echo.mjs');
  const prompts = join(scriptDir, 'prompts');
  const sessionFile = join(scriptDir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify(session));
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const startingOptions = ${JSON.stringify(CONFIG_OPTIONS)};
let configOptions = startingOptions;
let modes;
const sessionId = 'settings-session-' + process.pid;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: {} } });
  } else if (message.method === 'session/new') {
    const session = JSON.parse(readFileSync(${JSON.stringify(sessionFile)}, 'utf8'));
    configOptions = startingOptions.map((option) => ({
      ...option,
      currentValue: session.values?.[option.id] ?? option.currentValue,
    }));
    modes = session.modes;
    reply({ sessionId, configOptions, ...(modes === undefined ? {} : { modes }) });
  } else if (message.method === 'session/set_config_option') {
    const option = configOptions.find((entry) => entry.id === message.params.configId);
    if (option) option.currentValue = message.params.value;
    reply({ configOptions });
  } else if (message.method === 'session/set_mode') {
    if (modes !== undefined) modes = { ...modes, currentModeId: message.params.modeId };
    reply({});
  } else if (message.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(prompts)}, '.');
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'settings-offered' }
    } } });
    reply({ stopReason: 'end_turn' });
  } else if (message.id !== undefined) reply({});
}
`,
  );
  const agentsFile = join(agentDefinitionsDir, 'acp-agents.json');
  writeFileSync(
    agentsFile,
    JSON.stringify([
      {
        id: SETTINGS_AGENT_ID,
        name: SETTINGS_AGENT_NAME,
        command: process.execPath,
        args: [script],
      },
    ]),
  );
  return { agentsFile, prompts };
}

export function settingsAgentPromptCount(agent: SeededSettingsAgent): number {
  return existsSync(agent.prompts) ? readFileSync(agent.prompts, 'utf8').length : 0;
}

export async function registerSettingsAgent(page: Page): Promise<void> {
  await page.evaluate(
    (agent) => {
      const key = 'ok-acp-registered-agents-v1';
      localStorage.setItem(
        key,
        JSON.stringify({ agents: [agent], defaultKey: `${agent.source}:${agent.id}` }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key }));
    },
    { source: 'custom', id: SETTINGS_AGENT_ID, name: SETTINGS_AGENT_NAME },
  );
}

export function settingsLabelName(summary: string): string {
  return `New ${SETTINGS_AGENT_NAME} chat settings — ${summary}`;
}
