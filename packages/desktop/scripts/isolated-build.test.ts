import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolatedBuild } from '../../core/scripts/isolated-build.ts';

const env = {
  OK_ISOLATED_BUILD: '1',
  OK_CLOUD_ORIGIN: 'https://api.example.test',
  OK_SITE_ORIGIN: 'https://site.example.test',
};

describe('isolated desktop build', () => {
  afterEach(() => {
    vi.doUnmock('../../core/src/constants/isolated-profile.ts');
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  async function load(profile?: ReturnType<typeof isolatedBuild>) {
    vi.resetModules();
    if (profile)
      vi.doMock('../../core/src/constants/isolated-profile.ts', () => ({
        ISOLATED_PROFILE: profile,
      }));
    const { DESKTOP_PRODUCTS, currentDesktopProduct, currentMcpServerName, brainLocatorFileName } =
      await import('@inkeep/openknowledge-core/constants/product');
    const { backgroundHostPaths } = await import('../../core/src/background-host/paths.ts');
    const { OPEN_KNOWLEDGE_DOCS_URL } = await import(
      '@inkeep/openknowledge-core/constants/menu-labels'
    );
    const product = currentDesktopProduct();
    return {
      product,
      products: DESKTOP_PRODUCTS,
      host: backgroundHostPaths(product, '/home/example'),
      mcp: currentMcpServerName(),
      locator: brainLocatorFileName(),
      docs: OPEN_KNOWLEDGE_DOCS_URL,
    };
  }

  it('keeps installed channels unchanged even with the build variables at runtime', async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    for (const channel of ['stable', 'beta', 'cloud'] as const) {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const app = await load();
      expect(app.product).toBe(app.products[channel]);
      expect(app.docs).toBe('https://openknowledge.com/docs');
      expect(app.mcp).toBe(channel === 'stable' ? 'openknowledge' : `openknowledge-${channel}`);
    }
  });

  it('isolates host, sync, account, CLI and links even with a conflicting launch environment', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    vi.stubEnv('OK_CLOUD_ORIGIN', 'https://wrong.test');
    const ordinary = await load();
    const a = await load(isolatedBuild(env));
    const b = await load(isolatedBuild({ ...env, OK_CLOUD_ORIGIN: 'https://other.test' }));
    expect(a.product.productName).toContain('Internal');
    expect(a.docs).toBe('https://site.example.test/docs');
    expect(a.mcp).toBe(a.product.cliCommandName);
    expect(a.host.dataDir).not.toBe(b.host.dataDir);
    expect(a.host.controlSocketPath).not.toBe(b.host.controlSocketPath);
    expect(a.locator).not.toBe(b.locator);
    for (const field of [
      'appId',
      'productName',
      'protocolScheme',
      'cliCommandName',
      'mcpServerName',
      'mcpChainTag',
      'userHomeDirName',
      'keyringService',
      'signInKeyringService',
      'hostSignInKeyringService',
      'gatewayPort',
    ] as const) {
      const products = [...Object.values(ordinary.products), a.product, b.product];
      expect(new Set(products.map((p) => p[field])).size, field).toBe(products.length);
    }
    const { configuredCloudOrigin } = await import('../src/main/cloud/agent-sign-in.ts');
    const { parseCloudBrainUrl } = await import('@inkeep/openknowledge-core/cloud-brain-url');
    const { resolveIssuer } = await import('../../core/src/cloud-auth/discovery.ts');
    expect(configuredCloudOrigin()).toBe('https://other.test');
    expect(parseCloudBrainUrl('https://other.test/brains/one')?.projectId).toBe('one');
    expect(parseCloudBrainUrl('https://api.example.test/brains/one')).toBeNull();
    const fetchImpl = vi.fn();
    await expect(resolveIssuer('https://api.example.test/mcp', { fetchImpl })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sees the installed Cloud sync registry without using it as its own', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'isolated-sync-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const { product } = await load(isolatedBuild(env));
    const { otherInstallSyncing } = await import('../../core/src/cloud-folder-binding.ts');
    const cloud = join(home, '.openknowledge-cloud', 'background');
    const folder = join(home, 'work');
    mkdirSync(cloud, { recursive: true });
    mkdirSync(folder);
    writeFileSync(
      join(cloud, 'folder-bindings.json'),
      JSON.stringify({
        bindings: [{ folder, projectUrl: 'https://other.example.test/brains/one' }],
      }),
    );
    expect(otherInstallSyncing(folder, join(home, product.userHomeDirName), home)).toMatchObject({
      channel: 'cloud',
      productLabel: 'OpenKnowledge Cloud',
      relation: 'same',
    });
  });

  it('recognizes a previously bound internal folder from both a public app and another profile', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'existing-internal-sync-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const folder = join(home, 'work');
    mkdirSync(folder);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const id = isolatedBuild(env).id;
    const registry = join(home, `.openknowledge-internal-${id}`, 'background');
    mkdirSync(registry, { recursive: true });
    writeFileSync(
      join(registry, 'folder-bindings.json'),
      JSON.stringify({
        bindings: [{ folder, projectUrl: 'https://api.example.test/brains/one' }],
      }),
    );
    for (const profile of [
      undefined,
      isolatedBuild({ ...env, OK_SITE_ORIGIN: 'https://different.test' }),
    ]) {
      const { product } = await load(profile);
      const { otherInstallSyncing } = await import('../../core/src/cloud-folder-binding.ts');
      expect(otherInstallSyncing(folder, join(home, product.userHomeDirName), home)).toMatchObject({
        channel: `internal-${id}`,
        productLabel: `OpenKnowledge Internal ${id}`,
        relation: 'same',
      });
    }
  });

  it('separates local server ownership, manifests and discovery skill copies', async () => {
    const owners = new Set<string>();
    const locks = new Set<string>();
    const skills = new Set<string>();
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    for (const profile of [
      undefined,
      isolatedBuild(env),
      isolatedBuild({ ...env, OK_CLOUD_ORIGIN: 'https://other.test' }),
    ]) {
      const { product } = await load(profile);
      const { desktopOwner } = await import('@inkeep/openknowledge-core/constants/product');
      const { brainLockDir } = await import('../../core/src/named-brain-lock-dir.ts');
      const { RESERVED_PROJECT_SKILL_NAME } = await import('../../core/src/constants/editors.ts');
      const { isOpenKnowledgeSkillName } = await import(
        '../src/utility/agent-host/openknowledge-skill.ts'
      );
      for (const name of [
        'openknowledge',
        'open-knowledge',
        'open-knowledge-discovery',
        RESERVED_PROJECT_SKILL_NAME,
      ]) {
        expect(isOpenKnowledgeSkillName(name)).toBe(true);
      }
      const { openKnowledgeSkillTextFor } = await import(
        '../../core/src/skills-catalog/builtin-skill.ts'
      );
      const skill = openKnowledgeSkillTextFor(
        '---\nname: openknowledge\n---\nRun openknowledge-cloud with the OpenKnowledge Cloud app.',
        product,
      );
      expect(skill).toBe(
        `---\nname: ${RESERVED_PROJECT_SKILL_NAME}\n---\nRun ${product.cliCommandName} with the ${product.productName} app.`,
      );
      owners.add(desktopOwner());
      locks.add(brainLockDir('/home/example/notes', 'folder', '/home/example'));
      skills.add(RESERVED_PROJECT_SKILL_NAME);
    }
    expect([owners.size, locks.size, skills.size]).toEqual([3, 3, 3]);
  });

  it('accepts only the configured IPv6 loopback token resource', async () => {
    const origin = 'http://[::1]:4321';
    await load(isolatedBuild({ ...env, OK_CLOUD_ORIGIN: origin }));
    const { createCloudTokenProvider } = await import(
      '../../core/src/cloud-auth/token-provider.ts'
    );
    const { NATIVE_SIGN_IN_RESOURCE_PATH } = await import(
      '@inkeep/openknowledge-core/cloud-constants'
    );
    const accountTokenResult = vi.fn().mockResolvedValue({ kind: 'sign-in-required' });
    const token = createCloudTokenProvider({ accountTokenResult });
    expect(await token(origin + NATIVE_SIGN_IN_RESOURCE_PATH)).toEqual({ kind: 'signed-out' });
    expect(await token('http://[::1]:5432' + NATIVE_SIGN_IN_RESOURCE_PATH)).toEqual({
      kind: 'bad-request',
    });
    expect(accountTokenResult).toHaveBeenCalledExactlyOnceWith(origin);
  });

  it('packages only the internal protocol with no profile, publisher or updater', async () => {
    const { product } = await load(isolatedBuild(env));
    const { createVariantBuilderConfig, parseBuilderConfig } = await import(
      './desktop-variant-config.ts'
    );
    const config = createVariantBuilderConfig(
      parseBuilderConfig(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')),
      'cloud',
      {
        includePath: 'include',
        postInstallPath: 'install',
        postRemovePath: 'remove',
        postTransactionPath: 'transaction',
        localEntitlementsPath: 'local',
        signedEntitlementsPath: 'signed',
        helperInfoPath: 'helper',
        profileAvailable: true,
      },
      '1.0.0-beta.1',
    );
    expect(config.protocols.map((item) => item.schemes)).toEqual([[product.protocolScheme]]);
    expect(config.productName).toBe(product.productName);
    const { resolveInstanceLabel } = await import('../src/main/instance-identity.ts');
    expect(resolveInstanceLabel(`/profiles/${config.productName}`)).toBeNull();
    expect(config.publish).toEqual([]);
    expect(config.mac.identity).toBeNull();
    expect(config.mac.provisioningProfile).toBeUndefined();
    const { bootAutoUpdater } = await import('../src/main/auto-updater.ts');
    const importUpdater = vi.fn();
    expect(
      await bootAutoUpdater(importUpdater, {
        isPackaged: true,
        forceDevBypass: true,
        feedUrl: 'https://wrong.test',
        ipcMain: { handle() {}, removeHandler() {} },
        readState: vi.fn(),
        writeState: vi.fn(),
        getPrimaryWindow: () => null,
        getAppVersion: () => '1.0.0-beta.1',
        personalSettings: { read: vi.fn(), subscribe: vi.fn() },
      }),
    ).toBeNull();
    expect(importUpdater).not.toHaveBeenCalled();
  });

  it.each(['0', '', undefined])('requires explicit opt-in (%s)', (flag) => {
    expect(() => isolatedBuild({ ...env, OK_ISOLATED_BUILD: flag })).toThrow('OK_ISOLATED_BUILD');
  });

  it.each(['OK_CLOUD_ORIGIN', 'OK_SITE_ORIGIN'])('requires a bare secure %s', (key) => {
    for (const invalid of [
      undefined,
      '',
      'http://api.example.test',
      'https://x@y.test',
      'https://api.example.test/path',
      'https://api.example.test/..',
      'https://api.example.test?',
      'https://api.example.test#',
      'file:///tmp',
      'not an origin',
      'https://app.openknowledge.com',
      'https://openknowledge.com.:443/',
      'https://DOCS.OPENKNOWLEDGE.COM.',
      'https://www.openknowledge.com',
      'https://%6fpenknowledge.ai',
      'https://www.openknowledge.ai:8443',
    ]) {
      expect(() => isolatedBuild({ ...env, [key]: invalid })).toThrow(key);
    }
  });

  it('uses canonical origins for identity and scopes each deployment separately', () => {
    expect(
      isolatedBuild({
        ...env,
        OK_CLOUD_ORIGIN: 'https://app.staging.openknowledge.com/',
        OK_SITE_ORIGIN: 'https://STAGING.openknowledge.com:443',
      }),
    ).toMatchObject({
      cloudOrigin: 'https://app.staging.openknowledge.com',
      siteOrigin: 'https://staging.openknowledge.com',
    });
    const profile = isolatedBuild(env);
    expect(isolatedBuild({ ...env, OK_CLOUD_ORIGIN: 'https://API.example.test:443/' })).toEqual(
      profile,
    );
    const local = isolatedBuild({
      ...env,
      OK_CLOUD_ORIGIN: 'http://127.0.0.1:4000',
      OK_SITE_ORIGIN: 'http://localhost:3000',
    });
    expect(local.cloudOrigin).toBe('http://127.0.0.1:4000');
    expect(local.siteOrigin).toBe('http://localhost:3000');
    expect(
      new Set([
        profile.id,
        local.id,
        isolatedBuild({ ...env, OK_SITE_ORIGIN: 'https://other.test' }).id,
        isolatedBuild({ ...env, OK_CLOUD_ORIGIN: 'https://other.test' }).id,
      ]).size,
    ).toBe(4);
  });
});
