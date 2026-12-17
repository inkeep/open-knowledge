import { currentDesktopProduct, type DesktopProduct } from './product.ts';

type McpChainTag = DesktopProduct['mcpChainTag'];

function isInternalTag(tag: McpChainTag): tag is `-internal-${string}` {
  return tag.startsWith('-internal-');
}

export type McpLauncherEnvelope = 'split-command-args' | 'opencode-argv';
export type McpLauncherFamily = 'unix-chain' | 'windows-chain' | 'cloud-chain';

export type McpLauncherCapability =
  | 'macos-bundle'
  | 'linux-deb-bundle'
  | 'windows-global-cli'
  | 'npx-fallback'
  | 'macos-cloud-bundle'
  | 'ready-check';

export type KnownMcpLauncherDescriptor = {
  readonly envelope: McpLauncherEnvelope;
  readonly family: McpLauncherFamily;
  readonly revision: number;
  readonly knowledge: 'known';
  readonly capabilities: readonly McpLauncherCapability[];
};

export type FutureMcpLauncherDescriptor = {
  readonly envelope: McpLauncherEnvelope;
  readonly family: McpLauncherFamily;
  readonly revision: number;
  readonly knowledge: 'future';
  readonly capabilities: 'opaque';
};

export type McpLauncherDescriptor = KnownMcpLauncherDescriptor | FutureMcpLauncherDescriptor;

export type McpLauncherDeclineReason =
  | 'not-an-object'
  | 'unknown-envelope'
  | 'foreign-command'
  | 'malformed-argv'
  | 'malformed-marker'
  | 'unknown-revision'
  | 'dev-mode';

export type McpLauncherClassification =
  | {
      readonly kind: 'recognized';
      readonly disposition: 'keep' | 'upgrade';
      readonly descriptor: McpLauncherDescriptor;
    }
  | { readonly kind: 'declined'; readonly reason: McpLauncherDeclineReason };

export type McpLauncherRevisionCatalog = Readonly<
  Record<McpLauncherFamily, Readonly<Record<number, readonly McpLauncherCapability[]>>>
>;

const STABLE_MCP_LAUNCHER_REVISION_CATALOG = {
  'unix-chain': {
    1: ['macos-bundle', 'npx-fallback'],
    2: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback'],
    3: ['macos-cloud-bundle', 'macos-bundle', 'linux-deb-bundle', 'npx-fallback', 'ready-check'],
    4: ['macos-cloud-bundle', 'macos-bundle', 'linux-deb-bundle', 'npx-fallback', 'ready-check'],
    5: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback'],
    6: ['macos-bundle', 'linux-deb-bundle'],
    7: ['macos-bundle', 'linux-deb-bundle'],
  },
  'windows-chain': {
    1: ['windows-global-cli', 'npx-fallback'],
    2: ['windows-global-cli', 'npx-fallback', 'ready-check'],
    3: ['windows-global-cli', 'npx-fallback', 'ready-check'],
    4: ['windows-global-cli', 'npx-fallback'],
    5: ['windows-global-cli'],
    6: ['windows-global-cli'],
  },
  'cloud-chain': {
    1: ['macos-cloud-bundle'],
  },
} as const satisfies McpLauncherRevisionCatalog;

const MCP_LAUNCHER_REVISION_CATALOGS = {
  '': STABLE_MCP_LAUNCHER_REVISION_CATALOG,
  '-beta': {
    'unix-chain': {
      1: STABLE_MCP_LAUNCHER_REVISION_CATALOG['unix-chain'][1],
      2: STABLE_MCP_LAUNCHER_REVISION_CATALOG['unix-chain'][2],
      3: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback'],
      4: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback', 'ready-check'],
      5: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback'],
      6: STABLE_MCP_LAUNCHER_REVISION_CATALOG['unix-chain'][6],
      7: STABLE_MCP_LAUNCHER_REVISION_CATALOG['unix-chain'][7],
    },
    'windows-chain': {
      1: ['windows-global-cli', 'npx-fallback'],
      2: ['windows-global-cli', 'npx-fallback'],
      3: ['windows-global-cli', 'npx-fallback', 'ready-check'],
      4: ['windows-global-cli', 'npx-fallback'],
      5: STABLE_MCP_LAUNCHER_REVISION_CATALOG['windows-chain'][5],
      6: STABLE_MCP_LAUNCHER_REVISION_CATALOG['windows-chain'][6],
    },
    'cloud-chain': STABLE_MCP_LAUNCHER_REVISION_CATALOG['cloud-chain'],
  },
  '-cloud': {
    'unix-chain': {
      5: ['macos-cloud-bundle', 'ready-check'],
      6: ['macos-cloud-bundle'],
      7: ['macos-cloud-bundle'],
    },
    'windows-chain': {
      4: ['windows-global-cli', 'ready-check'],
      5: ['windows-global-cli'],
      6: ['windows-global-cli'],
    },
    'cloud-chain': STABLE_MCP_LAUNCHER_REVISION_CATALOG['cloud-chain'],
  },
  '-oss': { 'unix-chain': {}, 'windows-chain': {}, 'cloud-chain': {} },
  '-dev': {
    'unix-chain': {},
    'windows-chain': {},
    'cloud-chain': {},
  },
} as const satisfies Readonly<
  Record<Exclude<McpChainTag, `-internal-${string}`>, McpLauncherRevisionCatalog>
>;

export const RETIRED_MCP_LAUNCHER_FAMILIES: ReadonlySet<McpLauncherFamily> = new Set([
  'cloud-chain',
]);

type ExtractedLauncher = {
  readonly envelope: McpLauncherEnvelope;
  readonly family: McpLauncherFamily;
  readonly body: string;
};

function decline(reason: McpLauncherDeclineReason): McpLauncherClassification {
  return { kind: 'declined', reason };
}

function extractLauncher(
  entry: Record<string, unknown>,
): ExtractedLauncher | McpLauncherClassification {
  if (entry.command === 'node') return decline('dev-mode');

  if (typeof entry.command === 'string') {
    if (!Array.isArray(entry.args)) return decline('malformed-argv');
    if (entry.command === '/bin/sh') {
      if (
        entry.args.length !== 3 ||
        entry.args[0] !== '-l' ||
        entry.args[1] !== '-c' ||
        typeof entry.args[2] !== 'string'
      ) {
        return decline('malformed-argv');
      }
      return { envelope: 'split-command-args', family: 'unix-chain', body: entry.args[2] };
    }
    if (entry.command === 'powershell') {
      if (
        entry.args.length !== 4 ||
        entry.args[0] !== '-NoProfile' ||
        entry.args[1] !== '-NonInteractive' ||
        entry.args[2] !== '-Command' ||
        typeof entry.args[3] !== 'string'
      ) {
        return decline('malformed-argv');
      }
      return { envelope: 'split-command-args', family: 'windows-chain', body: entry.args[3] };
    }
    return decline('foreign-command');
  }

  if (entry.type !== 'local' || !Array.isArray(entry.command)) {
    return decline('unknown-envelope');
  }
  const [interpreter, ...args] = entry.command;
  if (interpreter === 'node') return decline('dev-mode');
  if (interpreter === '/bin/sh') {
    if (args.length !== 3 || args[0] !== '-l' || args[1] !== '-c' || typeof args[2] !== 'string') {
      return decline('malformed-argv');
    }
    return { envelope: 'opencode-argv', family: 'unix-chain', body: args[2] };
  }
  if (interpreter === 'powershell') {
    if (
      args.length !== 4 ||
      args[0] !== '-NoProfile' ||
      args[1] !== '-NonInteractive' ||
      args[2] !== '-Command' ||
      typeof args[3] !== 'string'
    ) {
      return decline('malformed-argv');
    }
    return { envelope: 'opencode-argv', family: 'windows-chain', body: args[3] };
  }
  return decline('foreign-command');
}

export function mcpChainMarkerPrefix(family: McpLauncherFamily, chainTag: McpChainTag): string {
  if (family === 'cloud-chain') return '# ok-mcp-cloud-v';
  return family === 'unix-chain' ? `# ok-mcp${chainTag}-v` : `# ok-mcp${chainTag}-win-v`;
}

function familyOf(extracted: ExtractedLauncher, chainTag: McpChainTag): McpLauncherFamily {
  return extracted.family === 'unix-chain' &&
    mcpChainMarkerPrefix('unix-chain', chainTag) !==
      mcpChainMarkerPrefix('cloud-chain', chainTag) &&
    revisionFromFirstLine(extracted.body, 'cloud-chain', '') !== null
    ? 'cloud-chain'
    : extracted.family;
}

function revisionFromFirstLine(
  body: string,
  family: McpLauncherFamily,
  chainTag: McpChainTag,
): number | null {
  const firstLine = body.split(/\r?\n/, 1)[0];
  const prefix = mcpChainMarkerPrefix(family, chainTag);
  if (firstLine === undefined || !firstLine.startsWith(prefix)) return null;
  const match = firstLine.slice(prefix.length).match(/^([1-9]\d*)$/);
  if (match === null || match === undefined) return null;
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) ? revision : null;
}

export function classifyMcpLauncherEntry(
  entry: unknown,
  catalog?: McpLauncherRevisionCatalog,
  chainTag: McpChainTag = currentDesktopProduct().mcpChainTag,
  retired: ReadonlySet<McpLauncherFamily> = RETIRED_MCP_LAUNCHER_FAMILIES,
): McpLauncherClassification {
  if (typeof entry !== 'object' || entry === null) return decline('not-an-object');
  const extracted = extractLauncher(entry as Record<string, unknown>);
  if ('kind' in extracted) return extracted;
  const family = familyOf(extracted, chainTag);
  if (chainTag === '-oss' && family === 'cloud-chain') return decline('foreign-command');

  const revision = revisionFromFirstLine(extracted.body, family, chainTag);
  if (revision === null) return decline('malformed-marker');

  const revisions: McpLauncherRevisionCatalog =
    catalog ?? MCP_LAUNCHER_REVISION_CATALOGS[isInternalTag(chainTag) ? '-cloud' : chainTag];
  const registry = revisions[family];
  if (retired.has(family))
    return {
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor:
        registry[revision] === undefined
          ? {
              envelope: extracted.envelope,
              family,
              revision,
              knowledge: 'future',
              capabilities: 'opaque',
            }
          : {
              envelope: extracted.envelope,
              family,
              revision,
              knowledge: 'known',
              capabilities: registry[revision],
            },
    };
  const highestKnown = Math.max(...Object.keys(registry).map(Number));
  if (revision > highestKnown) {
    return {
      kind: 'recognized',
      disposition: 'keep',
      descriptor: {
        envelope: extracted.envelope,
        family,
        revision,
        knowledge: 'future',
        capabilities: 'opaque',
      },
    };
  }

  const capabilities: readonly McpLauncherCapability[] | undefined = registry[revision];
  if (capabilities === undefined) return decline('unknown-revision');
  return {
    kind: 'recognized',
    disposition: revision === highestKnown ? 'keep' : 'upgrade',
    descriptor: {
      envelope: extracted.envelope,
      family,
      revision,
      knowledge: 'known',
      capabilities,
    },
  };
}
