import { parse } from 'smol-toml';
import { describe, expect, test } from 'vitest';
import {
  CODEX_CONFIG_ENV,
  codexTerminalSessionArgs,
  contextChoicesFor,
  effectiveContextTokens,
  parseCodexConfigEnv,
  withCodexContextWindow,
  withCodexNetworkAccess,
} from './codex-context.ts';

const sol = { maxContextWindow: 872_000, effectivePercent: 95 };
const gpt55 = { maxContextWindow: 272_000, effectivePercent: 95 };

describe('the window Codex actually grants', () => {
  test('a request under the ceiling is reduced only by the effective factor', () => {
    expect(effectiveContextTokens(500_000, sol)).toBe(475_000);
  });

  test('a request over the ceiling is clamped first, then reduced', () => {
    expect(effectiveContextTokens(9_999_999, sol)).toBe(828_400);
  });

  test('the ceiling follows the selected model, not the one the session started on', () => {
    expect(effectiveContextTokens(9_999_999, gpt55)).toBe(258_400);
  });

  test('an absent ceiling grants what was asked for', () => {
    expect(effectiveContextTokens(300_000, { maxContextWindow: null, effectivePercent: 95 })).toBe(
      285_000,
    );
  });

  test('a missing factor falls back to the observed 95 percent', () => {
    expect(
      effectiveContextTokens(500_000, { maxContextWindow: 872_000, effectivePercent: null }),
    ).toBe(475_000);
  });

  test('a nonsense request grants nothing rather than a negative window', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(effectiveContextTokens(bad, sol)).toBe(0);
    }
  });
});

describe('what a model offers to choose between', () => {
  test('a model whose default is below its ceiling offers both', () => {
    expect(
      contextChoicesFor({
        slug: 'sol',
        contextWindow: 256_000,
        maxContextWindow: 872_000,
        effectivePercent: 95,
      }),
    ).toEqual([256_000, 872_000]);
  });

  test('a model with one usable size offers exactly that one', () => {
    expect(
      contextChoicesFor({
        slug: 'x',
        contextWindow: 272_000,
        maxContextWindow: 272_000,
        effectivePercent: 95,
      }),
    ).toEqual([272_000]);
  });

  test('a catalog row carrying no sizes offers none rather than inventing one', () => {
    expect(
      contextChoicesFor({
        slug: 'x',
        contextWindow: null,
        maxContextWindow: null,
        effectivePercent: 95,
      }),
    ).toEqual([]);
  });
});

describe('the config the adapter reads at startup', () => {
  test('parsing tolerates every shape that is not an object', () => {
    for (const raw of [undefined, '', '   ', 'null', '[]', '"str"', '7']) {
      expect(parseCodexConfigEnv(raw)).toEqual({});
    }
  });

  test('a saved context window joins the config the adapter already has', () => {
    const env = withCodexContextWindow(
      {
        PATH: '/bin',
        [CODEX_CONFIG_ENV]: JSON.stringify({ sandbox_workspace_write: { network_access: true } }),
      },
      872000,
    );
    expect(env.PATH).toBe('/bin');
    expect(JSON.parse(env[CODEX_CONFIG_ENV] ?? '')).toEqual({
      sandbox_workspace_write: { network_access: true },
      model_context_window: 872000,
    });
  });
});

function asCodexReadsThem(args: readonly string[]) {
  const config: Record<string, unknown> = {};
  const flags: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg !== '-c') {
      flags.push(arg);
      continue;
    }
    index += 1;
    const override = args[index] ?? '';
    const split = override.indexOf('=');
    const keys = override.slice(0, split).split('.');
    const leaf = keys.pop() ?? '';
    let table = config;
    for (const key of keys) {
      table[key] ??= {};
      table = table[key] as Record<string, unknown>;
    }
    table[leaf] = parse(`value = ${override.slice(split + 1)}`).value;
  }
  return { config, flags };
}

describe('the codex arguments a terminal session runs with', () => {
  test("Codex runs in the chats' sandbox mode and reaches only the hosts it is given, each host one key however many dots it has", () => {
    const { config, flags } = asCodexReadsThem(
      codexTerminalSessionArgs({ allowedHosts: ['app.example.com', 'localhost', '127.0.0.1'] }),
    );

    expect(config).toEqual({
      sandbox_mode: 'workspace-write',
      sandbox_workspace_write: { network_access: true },
      features: {
        network_proxy: {
          enabled: true,
          domains: { 'app.example.com': 'allow', localhost: 'allow', '127.0.0.1': 'allow' },
        },
      },
    });
    expect(flags).toEqual(['--no-daemon']);
  });

  test.each([[['app.example.com', 'localhost', '127.0.0.1']], [['localhost', '127.0.0.1']]])(
    "a terminal's Codex gets the same network settings an in-app Codex chat gets for %j",
    (hosts) => {
      const {
        config: { sandbox_mode, ...network },
      } = asCodexReadsThem(codexTerminalSessionArgs({ allowedHosts: hosts }));

      expect(sandbox_mode).toBe('workspace-write');
      expect(network).toEqual(
        JSON.parse(withCodexNetworkAccess({}, hosts)[CODEX_CONFIG_ENV] ?? ''),
      );
    },
  );

  test('with no host to reach, Codex gets no network setting, as a chat does', () => {
    expect(asCodexReadsThem(codexTerminalSessionArgs({ allowedHosts: [] }))).toEqual({
      config: { sandbox_mode: 'workspace-write' },
      flags: ['--no-daemon'],
    });
    expect(withCodexNetworkAccess({ PATH: '/bin' }, [])).toEqual({ PATH: '/bin' });
  });

  test('a pinned MCP server reaches Codex as given, even when its command and arguments hold spaces, quotes, backslashes and control characters', () => {
    const mcpServer = {
      name: 'open-knowledge-cloud',
      command: '/Applications/Open Knowledge "Cloud".app/C:\\bin\\open-knowledge-cloud',
      args: ['mcp', '--brain-id', 'brain one', 'tab\there', 'line\nbreak', 'del\u007fend'],
      env: { OK_NOTE: 'a "quoted" \\ value' },
    };

    const { config, flags } = asCodexReadsThem(
      codexTerminalSessionArgs({ allowedHosts: ['localhost', '127.0.0.1'], mcpServer }),
    );

    expect(config).toEqual({
      sandbox_mode: 'workspace-write',
      sandbox_workspace_write: { network_access: true },
      features: {
        network_proxy: { enabled: true, domains: { localhost: 'allow', '127.0.0.1': 'allow' } },
      },
      mcp_servers: {
        'open-knowledge-cloud': {
          command: mcpServer.command,
          args: mcpServer.args,
          env: mcpServer.env,
        },
      },
    });
    expect(flags).toEqual(['--no-daemon']);
  });
});
