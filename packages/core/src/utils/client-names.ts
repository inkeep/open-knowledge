interface KnownClient {
  readonly label: string;
  readonly icon?:
    | 'claude'
    | 'cursor'
    | 'windsurf'
    | 'openai'
    | 'github'
    | 'cline'
    | 'gemini'
    | 'hermes'
    | 'lm-studio'
    | 'openclaw'
    | 'opencode'
    | 'pi';
  readonly names: readonly string[];
  readonly prefix?: string;
}

const KNOWN_CLIENTS: readonly KnownClient[] = [
  {
    label: 'Claude',
    icon: 'claude',
    names: [
      'claude',
      'claude-code',
      'claude-ai',
      'claude-acp',
      'claude-desktop',
      'anthropic-api',
      'anthropic-claudeai',
      'anthropic-toolbox',
    ],
    prefix: 'local-agent-mode-',
  },
  {
    label: 'Codex',
    icon: 'openai',
    names: ['codex', 'codex-mcp-client', 'codex-acp', 'chatgpt', 'openai-mcp'],
  },
  { label: 'Cursor', icon: 'cursor', names: ['cursor', 'cursor-vscode'] },
  { label: 'Windsurf', icon: 'windsurf', names: ['windsurf', 'windsurf-client', 'cascade'] },
  {
    label: 'Copilot',
    icon: 'github',
    names: [
      'copilot',
      'copilot-cli',
      'github-copilot',
      'github-copilot-cli',
      'github-copilot-developer',
    ],
  },
  { label: 'Cline', icon: 'cline', names: ['cline'] },
  {
    label: 'Gemini',
    icon: 'gemini',
    names: ['gemini', 'gemini-cli', 'gemini-cli-mcp-client', 'antigravity', 'antigravity-client'],
  },
  { label: 'Hermes', icon: 'hermes', names: ['hermes'] },
  { label: 'LM Studio', icon: 'lm-studio', names: ['lm-studio'] },
  { label: 'OpenClaw', icon: 'openclaw', names: ['openclaw'] },
  { label: 'OpenCode', icon: 'opencode', names: ['opencode'] },
  { label: 'Pi', icon: 'pi', names: ['pi', 'pi-acp'] },
  { label: 'Visual Studio Code', names: ['visual-studio-code'] },
];

export type PresenceIcon = NonNullable<KnownClient['icon']> | 'bot';

export const AGENT_ICON_COLORS: Record<string, string> = {
  claude: '#D97757',
  cursor: '#1B1912',
  windsurf: '#0B100F',
  openai: '#7A9DFF',
  github: '#8534F3',
  cline: '#9663F0',
  bot: '#727CF3',
};

export const AGENT_ICON_COLORS_DARK: Record<string, string> = {
  cursor: '#FFFFFF',
  windsurf: '#FFFFFF',
};

export const GENERIC_AGENT_NAME = 'Agent';

const BRIDGE_SUFFIX = / \(via mcp-remote [^)]*\)$/;

function ownName(name: string): string {
  return name.trim().replace(BRIDGE_SUFFIX, '');
}

function knownClient(name: string): KnownClient | undefined {
  const key = ownName(name)
    .toLowerCase()
    .replace(/[\s/]+/g, '-');
  return KNOWN_CLIENTS.find(
    ({ names, prefix }) => names.includes(key) || (prefix !== undefined && key.startsWith(prefix)),
  );
}

export function iconFromClientName(name = ''): PresenceIcon {
  return knownClient(name)?.icon ?? 'bot';
}

export function displayNameFromClientName(name = ''): string {
  return knownClient(name)?.label ?? (ownName(name) || GENERIC_AGENT_NAME);
}

export function agentOfPerson(person: string, agentName: string): string {
  return `${person}'s ${agentName === GENERIC_AGENT_NAME ? 'agent' : agentName}`;
}

export function presenceMarkOf(clientName: string | undefined): {
  icon: PresenceIcon;
  color: string;
} {
  const icon = iconFromClientName(clientName);
  return { icon, color: AGENT_ICON_COLORS[icon] ?? AGENT_ICON_COLORS.bot };
}
