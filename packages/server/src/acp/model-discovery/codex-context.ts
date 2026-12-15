export interface CodexCatalogModel {
  readonly slug: string;
  readonly visibility?: string | null;
  readonly contextWindow: number | null;
  readonly maxContextWindow: number | null;
  readonly effectivePercent: number | null;
}

export const CODEX_CONFIG_ENV = 'CODEX_CONFIG';

const DEFAULT_EFFECTIVE_PERCENT = 95;

export function effectiveContextTokens(
  requestedTokens: number,
  model: Pick<CodexCatalogModel, 'maxContextWindow' | 'effectivePercent'>,
): number {
  if (!Number.isFinite(requestedTokens) || requestedTokens <= 0) return 0;
  const ceiling = model.maxContextWindow ?? requestedTokens;
  const granted = Math.min(Math.floor(requestedTokens), ceiling);
  const percent = model.effectivePercent ?? DEFAULT_EFFECTIVE_PERCENT;
  return Math.floor((granted * percent) / 100);
}

export function contextChoicesFor(model: CodexCatalogModel): readonly number[] {
  const ceiling = model.maxContextWindow;
  const base = model.contextWindow;
  if (ceiling === null && base === null) return [];
  if (ceiling === null) return [base as number];
  if (base === null || base >= ceiling) return [ceiling];
  return [base, ceiling];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseCodexConfigEnv(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') return {};
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

export const CODEX_SANDBOX_MODE = 'workspace-write';

type CodexConfigValue = string | boolean | readonly string[] | CodexConfigTable;

interface CodexConfigTable {
  readonly [key: string]: CodexConfigValue;
}

interface CodexConfigSetting {
  readonly table: readonly string[];
  readonly key: string;
  readonly value: CodexConfigValue;
}

export interface CodexMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

function codexNetworkAccessSettings(
  allowedHosts: readonly string[],
): readonly CodexConfigSetting[] {
  if (allowedHosts.length === 0) return [];
  return [
    { table: ['sandbox_workspace_write'], key: 'network_access', value: true },
    { table: ['features', 'network_proxy'], key: 'enabled', value: true },
    {
      table: ['features', 'network_proxy'],
      key: 'domains',
      value: Object.fromEntries(allowedHosts.map((host) => [host, 'allow'])),
    },
  ];
}

function isList(value: CodexConfigValue): value is readonly string[] {
  return Array.isArray(value);
}

function withSetting(
  config: Record<string, unknown>,
  { table, key, value }: CodexConfigSetting,
): Record<string, unknown> {
  const [outer, ...inner] = table;
  if (outer !== undefined) {
    return {
      ...config,
      [outer]: withSetting(asRecord(config[outer]), { table: inner, key, value }),
    };
  }
  const merged =
    typeof value === 'object' && !isList(value) ? { ...asRecord(config[key]), ...value } : value;
  return { ...config, [key]: merged };
}

export function withCodexNetworkAccess(
  env: Record<string, string>,
  allowedDomains: readonly string[],
): Record<string, string> {
  if (allowedDomains.length === 0) return env;
  const next = codexNetworkAccessSettings(allowedDomains).reduce(
    withSetting,
    parseCodexConfigEnv(env[CODEX_CONFIG_ENV]),
  );
  return { ...env, [CODEX_CONFIG_ENV]: JSON.stringify(next) };
}

const TOML_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  '\\': '\\\\',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\f': '\\f',
  '\r': '\\r',
};

function tomlEscaped(char: string): string {
  const code = char.charCodeAt(0);
  if (code >= 0x20 && code !== 0x7f) return char;
  return `\\u${code.toString(16).padStart(4, '0')}`;
}

function tomlString(text: string): string {
  return `"${Array.from(text, (char) => TOML_ESCAPES[char] ?? tomlEscaped(char)).join('')}"`;
}

function tomlValue(value: CodexConfigValue): string {
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean') return String(value);
  if (isList(value)) return `[${value.map(tomlString).join(', ')}]`;
  const entries = Object.entries(value).map(
    ([key, item]) => `${tomlString(key)} = ${tomlValue(item)}`,
  );
  return `{${entries.join(', ')}}`;
}

function mcpServerSetting({ name, command, args, env }: CodexMcpServer): CodexConfigSetting {
  return {
    table: ['mcp_servers'],
    key: name,
    value: { command, args, ...(env === undefined ? {} : { env }) },
  };
}

export function codexTerminalSessionArgs(options: {
  readonly allowedHosts: readonly string[];
  readonly mcpServer?: CodexMcpServer;
}): readonly string[] {
  const settings: readonly CodexConfigSetting[] = [
    { table: [], key: 'sandbox_mode', value: CODEX_SANDBOX_MODE },
    ...codexNetworkAccessSettings(options.allowedHosts),
    ...(options.mcpServer === undefined ? [] : [mcpServerSetting(options.mcpServer)]),
  ];
  return [
    ...settings.flatMap(({ table, key, value }) => [
      '-c',
      `${[...table, key].join('.')}=${tomlValue(value)}`,
    ]),
    '--no-daemon',
  ];
}

export function withCodexContextWindow(
  env: Record<string, string>,
  tokens: number,
): Record<string, string> {
  const config = parseCodexConfigEnv(env[CODEX_CONFIG_ENV]);
  return {
    ...env,
    [CODEX_CONFIG_ENV]: JSON.stringify({ ...config, model_context_window: tokens }),
  };
}

export function isSelectableCatalogModel(model: CodexCatalogModel): boolean {
  return (model.visibility ?? 'list') === 'list';
}
