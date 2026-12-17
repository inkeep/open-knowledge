import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { LOOPBACK_VIA_SANDBOX_PROXY_ENV } from '@inkeep/openknowledge-core/cloud-token-client';
import { afterEach, expect, test } from 'vitest';
import { watchLauncher } from '../tests/support/launcher-stderr.test-helper.ts';

import {
  nodeRuntimeFixture,
  posixFixtureCommand,
  posixFixtureEnv,
  posixFixturePath,
} from '../tests/support/posix-wrapper.test-helper.ts';

const WINDOWS_HAS_NO_EXEC_PROCESS_REPLACEMENT = process.platform === 'win32';
const WINDOWS_HAS_NO_PROCESS_GROUP_SIGNALS = process.platform === 'win32';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-shim-')));
  roots.push(home);
  const app = join(home, 'Moved Apps/OpenKnowledge Cloud.app');
  const shim = join(app, 'Contents/Resources/cli/bin/openknowledge-cloud.sh');
  const runtime = join(app, 'Contents/MacOS/OpenKnowledge Cloud');
  const cli = join(app, 'Contents/Resources/cli/project/openknowledge.mjs');
  for (const file of [shim, runtime, cli]) mkdirSync(dirname(file), { recursive: true });
  copyFileSync(new URL('../resources/cli/bin/openknowledge.sh', import.meta.url), shim);
  chmodSync(shim, 0o755);
  writeFileSync(cli, 'fixture');
  writeFileSync(
    runtime,
    `#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "\${NODE_OPTIONS-unset}" "$OK_NODE_OPTIONS" "$@"\nexit 17\n`,
    { mode: 0o755 },
  );
  return { home, shim, cli, runtime };
}
test('the real shell shim resolves relative links, preserves argv/status and needs no PATH tools', () => {
  const { home, cli } = fixture();
  const link = join(home, 'openknowledge-cloud');
  symlinkSync(
    'Moved Apps/OpenKnowledge Cloud.app/Contents/Resources/cli/bin/openknowledge-cloud.sh',
    link,
  );
  const result = spawnSync(
    ...posixFixtureCommand(link, ['exec', 'printf "$HOME"', '--args', '{"stdin":"a b"}']),
    {
      encoding: 'utf8',
      env: posixFixtureEnv(
        { HOME: home, PATH: '/missing', NODE_OPTIONS: '--trace-warnings' },
        home,
      ),
    },
  );
  expect(result.status).toBe(17);
  expect(result.stdout.split('\n')).toEqual([
    '1',
    'unset',
    '--trace-warnings',
    posixFixturePath(cli),
    'exec',
    'printf "$HOME"',
    '--args',
    '{"stdin":"a b"}',
    '',
  ]);
});
test('a missing artifact is actionable and the legacy wrapper is not invoked', () => {
  const { home, shim, runtime } = fixture();
  rmSync(runtime);
  const result = spawnSync(...posixFixtureCommand(shim, ['--help']), {
    encoding: 'utf8',
    env: posixFixtureEnv({ HOME: home, PATH: '/missing' }, home),
  });
  expect(result.status).toBe(69);
  expect(result.stderr).toContain('Reinstall OpenKnowledge Cloud');
  expect(readFileSync(shim, 'utf8')).not.toContain('ok.sh');
  expect(() =>
    execFileSync(...posixFixtureCommand('/bin/sh', ['-n', posixFixturePath(shim)])),
  ).not.toThrow();
});
test('a missing artifact in a Stable bundle names the Stable app', () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-shim-')));
  roots.push(home);
  const shim = join(
    home,
    'Applications/OpenKnowledge.app/Contents/Resources/cli/bin/openknowledge.sh',
  );
  mkdirSync(dirname(shim), { recursive: true });
  copyFileSync(new URL('../resources/cli/bin/openknowledge.sh', import.meta.url), shim);
  chmodSync(shim, 0o755);
  const result = spawnSync(...posixFixtureCommand(shim, ['--help']), {
    encoding: 'utf8',
    env: posixFixtureEnv({ HOME: home, PATH: '/missing' }, home),
  });
  expect(result.status).toBe(69);
  expect(result.stderr).toContain('Reinstall OpenKnowledge,');
  expect(result.stderr).not.toContain('Cloud');
});
test('the shim runs through the Dock-less server helper when the bundle ships one', () => {
  const { home, shim, cli } = fixture();
  const helper = join(
    home,
    'Moved Apps/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper',
  );
  mkdirSync(dirname(helper), { recursive: true });
  writeFileSync(helper, '#!/bin/sh\nprintf "helper %s %s\\n" "$ELECTRON_RUN_AS_NODE" "$*"\n', {
    mode: 0o755,
  });
  const result = spawnSync(...posixFixtureCommand(shim, ['--version']), {
    encoding: 'utf8',
    env: posixFixtureEnv({ HOME: home, PATH: '/missing' }, home),
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`helper 1 ${posixFixturePath(cli)} --version\n`);
});
const CODESIGN_LINE =
  '[1105/103025.283929:ERROR:electron/shell/common/mac/codesign_util.cc:149] SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-2147409622 "(null)" (-2147409622)';
function runtimeScript(paths: { runtime: string }, body: string) {
  writeFileSync(paths.runtime, `#!/bin/sh\nprintf '%s\\n' '${CODESIGN_LINE}' >&2\n${body}\n`, {
    mode: 0o755,
  });
}
test("the runtime's trust and codesign log lines are dropped from a captured stderr and everything else passes through", () => {
  const paths = fixture();
  runtimeScript(
    paths,
    [
      "printf '%s\\n' 'ERROR: failed to copy trust settings of system certificate-25291' 'warning: kept' 'error: codesign_util.cc:149 named by a message' '[1105/103025.283929:ERROR:electron/shell/browser/api/electron_api_app.cc:1] kept' >&2",
      '/bin/cat',
      'exit 3',
    ].join('\n'),
  );
  const result = spawnSync(...posixFixtureCommand(paths.shim, ['exec', 'cat notes.md']), {
    encoding: 'utf8',
    input: 'piped stdin\n',
    env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
  });
  expect(result.status).toBe(3);
  expect(result.stdout).toBe('piped stdin\n');
  expect(result.stderr).toBe(
    'warning: kept\nerror: codesign_util.cc:149 named by a message\n[1105/103025.283929:ERROR:electron/shell/browser/api/electron_api_app.cc:1] kept\n',
  );
});
test.skipIf(WINDOWS_HAS_NO_EXEC_PROCESS_REPLACEMENT)(
  'the runtime keeps the shim process, so a stop request signals it directly',
  () => {
    const paths = fixture();
    runtimeScript(paths, 'printf "%s\\n" "$$"');
    const result = spawnSync(...posixFixtureCommand(paths.shim, ['exec', 'ls']), {
      encoding: 'utf8',
      env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${result.pid}\n`);
    expect(result.stderr).toBe('');
  },
);
test('a closed stdin reaches the runtime instead of failing the shim', () => {
  const paths = fixture();
  runtimeScript(paths, "printf 'ran\\n'\nexit 5");
  const result = spawnSync(
    ...posixFixtureCommand('/bin/sh', ['-c', '"$0" exec ls <&-', posixFixturePath(paths.shim)]),
    {
      encoding: 'utf8',
      env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
    },
  );
  expect(result.status).toBe(5);
  expect(result.stdout).toBe('ran\n');
  expect(result.stderr).toBe('');
});
test('a closed stderr reaches the runtime instead of a filter with no reader', () => {
  const paths = fixture();
  runtimeScript(paths, "printf 'ran\\n'\nexit 5");
  const result = spawnSync(
    ...posixFixtureCommand('/bin/sh', ['-c', '"$0" exec ls 2>&-', posixFixturePath(paths.shim)]),
    {
      encoding: 'utf8',
      env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
    },
  );
  expect(result.status).toBe(5);
  expect(result.stdout).toBe('ran\n');
});
test.each(['Remove it? [y/N] ', '[y/N] '])(
  'an unterminated prompt %j reaches a captured stderr before the answer and output keeps its exact bytes',
  async (prompt) => {
    const paths = fixture();
    runtimeScript(
      paths,
      `printf '%s' '${prompt}' >&2\nread -r answer\nprintf 'answered %s; no newline' "$answer" >&2`,
    );
    const child = spawn(...posixFixtureCommand(paths.shim, ['uninstall']), {
      env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
    });
    const launcher = watchLauncher(child);
    await launcher.until((stderr) => stderr.endsWith(prompt));
    child.stdin.end('y\n');
    const [code] = await once(child, 'close');
    expect(code).toBe(0);
    expect(launcher.stderr()).toBe(`${prompt}answered y; no newline`);
  },
);
test("the caller's Perl settings do not reach the filter", () => {
  const paths = fixture();
  runtimeScript(paths, "printf 'error: unknown option\\n' >&2\nexit 1");
  const result = spawnSync(...posixFixtureCommand(paths.shim, ['--bogus']), {
    encoding: 'utf8',
    env: posixFixtureEnv(
      {
        HOME: paths.home,
        PATH: '/missing',
        PERL5OPT: '-CS',
        PERL_UNICODE: 'SDA',
        PERLIO: ':utf8',
      },
      paths.home,
    ),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('error: unknown option\n');
});
test.skipIf(WINDOWS_HAS_NO_PROCESS_GROUP_SIGNALS).each(['SIGTERM', 'SIGHUP'] as const)(
  "a %s to the caller's process group reaches the runtime once and its cleanup output still arrives",
  async (signal) => {
    const paths = fixture();
    writeFileSync(
      paths.cli,
      [
        `process.stderr.write(${JSON.stringify(`${CODESIGN_LINE}\n`)});`,
        'let received = 0;',
        `process.on(${JSON.stringify(signal)}, () => {`,
        '  received += 1;',
        "  process.stderr.write('stopped ' + received + '\\n');",
        "  setTimeout(() => { process.stderr.write('cleaned up\\n'); process.exit(3); }, 200);",
        '});',
        'setTimeout(() => process.exit(9), 10_000);',
        "process.stderr.write('listening\\n');",
      ].join('\n'),
    );
    writeFileSync(paths.runtime, nodeRuntimeFixture(), { mode: 0o755 });
    const child = spawn(...posixFixtureCommand(paths.shim, ['exec', 'ls']), {
      detached: true,
      env: posixFixtureEnv({ HOME: paths.home, PATH: '/missing' }, paths.home),
    });
    const launcher = watchLauncher(child, { group: true });
    await launcher.until((stderr) => stderr.includes('listening\n'));
    process.kill(-(child.pid as number), signal);
    const [code] = await once(child, 'close');
    expect(code).toBe(3);
    expect(launcher.stderr()).toBe('listening\nstopped 1\ncleaned up\n');
  },
);
const FETCHING_CLI =
  "fetch(process.argv[2], { signal: AbortSignal.timeout(5000) }).then((r) => console.log(r.status), (e) => console.log('failed', e.cause?.code ?? e.message));";
function fetchingFixture() {
  const paths = fixture();
  writeFileSync(paths.runtime, nodeRuntimeFixture(), { mode: 0o755 });
  writeFileSync(paths.cli, FETCHING_CLI);
  return paths;
}
function ossFetchingFixture() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-shim-')));
  roots.push(home);
  const contents = join(home, 'Applications/OpenKnowledge-OSS.app/Contents');
  const shim = join(contents, 'Resources/cli/bin/openknowledge-oss.sh');
  const runtime = join(contents, 'MacOS/OpenKnowledge-OSS');
  const cli = join(contents, 'Resources/cli/project/openknowledge.mjs');
  for (const file of [shim, runtime, cli]) mkdirSync(dirname(file), { recursive: true });
  copyFileSync(new URL('../resources/cli/bin/oss-project.sh', import.meta.url), shim);
  chmodSync(shim, 0o755);
  writeFileSync(runtime, nodeRuntimeFixture(), { mode: 0o755 });
  writeFileSync(cli, FETCHING_CLI);
  return { home, shim, path: '/usr/bin:/bin' };
}

async function viaShim(shim: string, url: string, env: Record<string, string>) {
  const command =
    process.platform === 'win32'
      ? posixFixtureCommand('/bin/sh', ['-c', 'exec "$0" "$@" 2>&-', posixFixturePath(shim), url])
      : posixFixtureCommand(shim, [url]);
  const { stdout } = await promisify(execFile)(...command, {
    env: posixFixtureEnv({ PATH: '/missing', ...env }, env.HOME),
  });
  return stdout.trim();
}

async function expectProxyRules({
  shim,
  home,
  path,
}: {
  shim: string;
  home: string;
  path?: string;
}) {
  const local = createServer((_, response) => response.end('ok'));
  let proxyHits = 0;
  const proxy = createServer((_, response) => {
    proxyHits++;
    response.statusCode = 502;
    response.end();
  });
  proxy.on('connect', (_, socket) => {
    proxyHits++;
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  for (const server of [local, proxy])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const portOf = (server: typeof local) => (server.address() as { port: number }).port;
  try {
    const usedProxy = async (env: Record<string, string>, url = 'http://proxied.invalid/') => {
      const before = proxyHits;
      await viaShim(shim, url, {
        HOME: home,
        ...(path && { PATH: path }),
        HTTP_PROXY: `http://127.0.0.1:${portOf(proxy)}`,
        ...env,
      });
      return proxyHits > before;
    };
    expect(
      await usedProxy({ NO_PROXY: 'example.com' }, `http://127.0.0.1:${portOf(local)}/mcp`),
    ).toBe(false);
    expect(await usedProxy({})).toBe(true);
    expect(await usedProxy({ NODE_USE_ENV_PROXY: '0' })).toBe(false);
    expect(await usedProxy({ NO_PROXY: 'proxied.invalid' })).toBe(false);
    expect(await usedProxy({ no_proxy: 'proxied.invalid', NO_PROXY: 'other.example' })).toBe(false);
    expect(await usedProxy({ NO_PROXY: '*' })).toBe(false);
    const loopback = `http://127.0.0.1:${portOf(local)}/mcp`;
    expect(
      await usedProxy(
        { [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: '1', SANDBOX_RUNTIME: '1', NO_PROXY: 'localhost' },
        loopback,
      ),
    ).toBe(true);
    expect(await usedProxy({ [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: '1' }, loopback)).toBe(false);
    expect(await usedProxy({ SANDBOX_RUNTIME: '1' }, loopback)).toBe(false);
    const codexProxy = {
      [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: 'codex',
      CODEX_NETWORK_PROXY_ACTIVE: '1',
    };
    expect(await usedProxy({ ...codexProxy, NO_PROXY: 'localhost' }, loopback)).toBe(true);
    expect(
      await usedProxy(
        { [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: 'codex', NO_PROXY: 'localhost' },
        loopback,
      ),
    ).toBe(false);
    expect(
      await viaShim(shim, loopback, {
        HOME: home,
        ...(path && { PATH: path }),
        ...codexProxy,
        HTTP_PROXY: `http://127.0.0.1:${portOf(proxy)}`,
        http_proxy: 'http://proxy.corp.invalid:3128',
      }),
    ).toBe('200');
    expect(
      await viaShim(shim, loopback, {
        HOME: home,
        ...(path && { PATH: path }),
        ...codexProxy,
        HTTP_PROXY: 'http://proxy.corp.invalid:3128',
      }),
    ).toBe('200');
  } finally {
    for (const server of [local, proxy]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

test('the shim sends Cloud calls through a configured proxy but keeps loopback and the user bypass list direct', async () => {
  await expectProxyRules(fetchingFixture());
}, 60_000);

test('the OSS project shim applies the same proxy and loopback rules as the official one', async () => {
  await expectProxyRules(ossFetchingFixture());
}, 60_000);
