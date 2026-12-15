import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APPLE_TEAM_ID, appleAppLinks, DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  helperBundleStartArgs,
  SYSTEM_APP_LAUNCHER,
} from '@inkeep/openknowledge-core/helper-bundle';
import {
  backgroundHostPaths,
  ControlError,
  confirmGatewayOwner,
  processStartToken,
  readGatewayDiscovery,
  readSystemProcessStart,
  thisComputersSettingsFile,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import { FileLock } from '@inkeep/openknowledge-native-config';
import {
  assessLockHolder,
  parseProcessTableLine,
  readProcessLockDetailed,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';

const STEP_TIMEOUT_MS = 30_000;
const HOST_ARGS = /\shost\s+--host-kind(?:\s|=)/;

export function bundlePaths(bundle, productName) {
  const app = resolve(bundle);
  return {
    app,
    menuBar: join(app, 'Contents', 'Library', 'LoginItems', `${productName} Menu.app`),
    launcher: join(app, 'Contents', 'Library', 'LoginItems', `${productName} Launcher.app`),
    loginItemTool: join(app, 'Contents', 'MacOS', 'login-item'),
    serverHelper: join(app, 'Contents', 'Frameworks', `${productName} Server.app`),
    helperBinary: join(
      app,
      'Contents',
      'Frameworks',
      `${productName} Server.app`,
      'Contents',
      'MacOS',
      `${productName} Helper`,
    ),
    cliEntry: join(app, 'Contents', 'Resources', 'cli', 'dist', 'cli.mjs'),
    brainCli: join(app, 'Contents', 'Resources', 'cli', 'project', 'openknowledge.mjs'),
    keyring: join(app, 'Contents', 'Resources', 'app.asar', 'node_modules', '@napi-rs', 'keyring'),
  };
}

export function loginItemState(dump, bundleId) {
  const block = dump
    .split(/\n\s*\n/)
    .find((entry) =>
      new RegExp(`Identifier:\\s*(\\d+\\.)?${bundleId.replaceAll('.', '\\.')}\\s*$`, 'm').test(
        entry,
      ),
    );
  if (!block) return 'missing';
  const disposition = /Disposition:\s*\[([^\]]*)\]/.exec(block)?.[1] ?? '';
  return /\benabled\b/.test(disposition) && !/\bdisabled\b/.test(disposition)
    ? 'enabled'
    : 'disabled';
}

export function shippedLaunchEntries(paths) {
  return [paths.app, paths.menuBar].flatMap((bundle) => {
    const folder = join(bundle, 'Contents', 'Library', 'LaunchAgents');
    return existsSync(folder) ? readdirSync(folder).map((name) => join(folder, name)) : [];
  });
}

export function productRegistrations(dump, appId) {
  const ours = new RegExp(
    `^\\s*(?:Identifier|Bundle Identifier|Parent Identifier):\\s*(?:\\d+\\.)?${appId.replaceAll('.', '\\.')}(?:\\.\\S+)?\\s*$`,
    'm',
  );
  const field = (block, name) => new RegExp(`^\\s*${name}:\\s*(.*)$`, 'm').exec(block)?.[1]?.trim();
  return dump
    .split(/\n\s*\n/)
    .filter((block) => ours.test(block))
    .map((block) => `${field(block, 'Type') ?? '?'} ${field(block, 'Identifier') ?? '?'}`)
    .sort();
}

export function responsiblePath(procinfo) {
  return /^responsible path = (.+)$/m.exec(procinfo)?.[1]?.trim() ?? null;
}

export function menuBarIconProblems(paths) {
  const problems = [];
  for (const key of ['CFBundleIconFile', 'CFBundleIconName']) {
    const app = plistValue(paths.app, key);
    const menuBar = plistValue(paths.menuBar, key);
    if (menuBar !== app) problems.push(`${key} is ${menuBar}, expected the app's ${app}`);
  }
  for (const file of [plistValue(paths.menuBar, 'CFBundleIconFile'), 'Assets.car']) {
    const path = join(paths.menuBar, 'Contents', 'Resources', file);
    if (!existsSync(path) || statSync(path).size === 0)
      problems.push(`${path} is missing or empty`);
  }
  return problems;
}

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    timeout: STEP_TIMEOUT_MS,
    ...options,
  });
  if (result.error) throw new Error(`${file} ${args.join(' ')}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`${file} ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

function plistValue(bundle, key) {
  return execFileSync('/usr/libexec/PlistBuddy', [
    '-c',
    `Print :${key}`,
    join(bundle, 'Contents', 'Info.plist'),
  ])
    .toString()
    .trim();
}

export function associatedDomains(entitlementsXml) {
  const array =
    /<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
      entitlementsXml,
    );
  if (array === null) return [];
  return [...array[1].matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);
}

export function applicationIdentifier(entitlementsXml) {
  return /<key>com\.apple\.application-identifier<\/key>\s*<string>([^<]*)<\/string>/.exec(
    entitlementsXml,
  )?.[1];
}

const CLOUD_APP_LINKS = 'applinks:app.openknowledge.com';

export function signedAppIdProblem(appId, bundleId, productName) {
  const product = Object.values(DESKTOP_PRODUCTS).find(
    (candidate) => candidate.productName === productName,
  );
  if (product === undefined) return `no desktop product is named ${productName}`;
  if (bundleId !== product.appId)
    return `the app has bundle identifier ${bundleId}, not ${product.appId} of ${productName}`;
  const expected = `${APPLE_TEAM_ID}.${product.appId}`;
  if (!appleAppLinks().applinks.details.some((detail) => detail.appIDs.includes(expected)))
    return `the Cloud does not advertise the application identifier ${expected}`;
  if (appId !== expected)
    return `the app is signed with application identifier ${appId}, not ${expected}`;
  return null;
}

function checkAppLinks(paths, productName) {
  const signed = run('codesign', ['-d', '--entitlements', '-', '--xml', paths.app]);
  if (!associatedDomains(signed).includes(CLOUD_APP_LINKS))
    throw new Error(`${paths.app} is signed without ${CLOUD_APP_LINKS} in its associated domains`);
  const appId = applicationIdentifier(signed);
  const problem = signedAppIdProblem(
    appId,
    plistValue(paths.app, 'CFBundleIdentifier'),
    productName,
  );
  if (problem !== null) throw new Error(`${paths.app}: ${problem}`);
  console.log(`app links: the signed app ${appId} claims ${CLOUD_APP_LINKS}`);
}

function checkSignatures(paths) {
  for (const code of [
    paths.app,
    paths.menuBar,
    paths.launcher,
    paths.loginItemTool,
    paths.serverHelper,
  ]) {
    if (!existsSync(code)) throw new Error(`missing nested program ${code}`);
    run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', code]);
    const text = spawnSync('codesign', ['-dv', '--verbose=4', code], { encoding: 'utf8' }).stderr;
    if (!text.includes('Authority=Developer ID Application'))
      throw new Error(`${code} is not signed with a Developer ID`);
    if (!/flags=.*runtime/.test(text)) throw new Error(`${code} lacks the hardened runtime`);
  }
  run('spctl', ['--assess', '--type', 'execute', '--verbose=2', paths.app]);
  console.log(
    'signatures: app, menu-bar app, launcher, login-item tool and server helper verified; Gatekeeper accepts the app',
  );
}

function keychainRoundTrip(paths, service) {
  const script = (body) =>
    `const { Entry } = require(${JSON.stringify(paths.keyring)}); const entry = new Entry(${JSON.stringify(service)}, 'post-sign-smoke'); ${body}`;
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  run(paths.helperBinary, ['-e', script("entry.setPassword('written-by-first-process');")], {
    env,
  });
  const read = run(
    paths.helperBinary,
    ['-e', script('process.stdout.write(String(entry.getPassword())); entry.deletePassword();')],
    { env },
  );
  if (read !== 'written-by-first-process')
    throw new Error(`a second signed host process read ${JSON.stringify(read)} back`);
  console.log(
    'keychain: two signed host processes wrote, read and deleted an item without a prompt',
  );
}

function noLaunchEntry(paths) {
  const shipped = shippedLaunchEntries(paths);
  if (shipped.length > 0) throw new Error(`a launch entry ships in the app: ${shipped.join(', ')}`);
  console.log('launch entry: none ships in the app or its menu-bar app');
}

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

function quitIfRunning(bundleId) {
  run('/usr/bin/osascript', [
    '-e',
    `if application id "${bundleId}" is running then tell application id "${bundleId}" to quit`,
  ]);
}

function gatewayLockHolder(hostPaths) {
  const record = readProcessLockDetailed({ lockName: 'gateway', lockDir: hostPaths.runDir });
  return record.status === 'live' ? record.lock : null;
}

export function isAppHostRow(paths, row) {
  return row.command.startsWith(`${paths.helperBinary} `) && HOST_ARGS.test(row.command);
}

function startingHost(paths) {
  const host = run('/bin/ps', ['-ww', '-A', '-o', 'pid=,ppid=,uid=,args='], {
    maxBuffer: Number.POSITIVE_INFINITY,
  })
    .split('\n')
    .flatMap((line) => parseProcessTableLine(line) ?? [])
    .find((row) => isAppHostRow(paths, row));
  return host === undefined
    ? null
    : { pid: host.pid, processStart: processStartToken(readSystemProcessStart(host.pid)) ?? null };
}

function ownerLockHeld(hostPaths) {
  if (!existsSync(hostPaths.ownerLockPath)) return false;
  try {
    new FileLock(hostPaths.ownerLockPath).release();
    return false;
  } catch (error) {
    if (error instanceof Error && error.message === 'FILE_LOCKED') return true;
    throw error;
  }
}

function processStillStarting(paths, hostPaths) {
  const holder = gatewayLockHolder(hostPaths);
  if (holder !== null)
    return `process ${holder.pid} (start ${JSON.stringify(holder.processStart ?? null)}) still holds the gateway lock and did not answer as its owner`;
  const host = startingHost(paths);
  if (host !== null)
    return `background process ${host.pid} (start ${JSON.stringify(host.processStart)}) is still starting and wrote no gateway lock`;
  if (ownerLockHeld(hostPaths))
    return `a process holds ${hostPaths.ownerLockPath} but wrote no gateway lock`;
  return null;
}

async function stopRunningProcess(paths, hostPaths, deadline) {
  for (;;) {
    const owner = await confirmGatewayOwner(hostPaths, {
      client: 'cli',
      version: 'post-sign-smoke',
      lock: gatewayLock,
    });
    if (owner) {
      const left = deadline - Date.now();
      try {
        if (left > 0) await owner.control.request('stop', {}, { timeoutMs: left });
      } finally {
        owner.control.close();
      }
      if (!(await waitForProcessExit(owner.discovery.pid, deadline)))
        throw new Error(
          `call-start precondition: process ${owner.discovery.pid} answered as the gateway's owner but did not stop within ${STEP_TIMEOUT_MS} ms of the step's start`,
        );
      return;
    }
    const starting = processStillStarting(paths, hostPaths);
    if (starting === null) return;
    const left = deadline - Date.now();
    if (left <= 0)
      throw new Error(
        `call-start precondition: ${starting} within ${STEP_TIMEOUT_MS} ms of the step's start`,
      );
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, left)));
  }
}

async function servingProcess(hostPaths, deadline) {
  for (;;) {
    const owner = await confirmGatewayOwner(hostPaths, {
      client: 'cli',
      version: 'post-sign-smoke',
      lock: gatewayLock,
    });
    if (owner) {
      try {
        const status = await owner.control.request('status', {}, { timeoutMs: STEP_TIMEOUT_MS });
        return { pid: owner.discovery.pid, trigger: status?.trigger };
      } finally {
        owner.control.close();
      }
    }
    if (Date.now() >= deadline)
      throw new Error(
        `no background process served within ${STEP_TIMEOUT_MS} ms of the call-start request (discovery: ${JSON.stringify(readGatewayDiscovery(hostPaths))})`,
      );
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

async function callStartReadback(paths, home = homedir()) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  const hostPaths = backgroundHostPaths(
    { userHomeDirName: plistValue(paths.menuBar, 'OKUserHomeDirName') },
    home,
  );
  const appId = plistValue(paths.app, 'CFBundleIdentifier');
  const menuId = plistValue(paths.menuBar, 'CFBundleIdentifier');
  const launcherId = plistValue(paths.launcher, 'CFBundleIdentifier');
  for (const bundleId of [appId, menuId]) quitIfRunning(bundleId);
  await stopRunningProcess(paths, hostPaths, deadline);
  rmSync(hostPaths.launchRequestPath, { force: true });
  const census = () => productRegistrations(run('sudo', ['sfltool', 'dumpbtm']), appId);
  const before = census();
  if (!before.some((entry) => entry.endsWith(launcherId)))
    throw new Error(
      `the registration census did not list the login item registered just before it: ${JSON.stringify(before)}`,
    );
  run(
    SYSTEM_APP_LAUNCHER,
    helperBundleStartArgs({
      bundle: paths.serverHelper,
      channel: plistValue(paths.menuBar, 'OKChannel'),
      cliEntry: paths.cliEntry,
      trigger: 'pipe',
      logPath: hostPaths.logPath,
    }),
  );
  const serving = await servingProcess(hostPaths, Date.now() + STEP_TIMEOUT_MS);
  if (serving.trigger !== 'pipe')
    throw new Error(
      `call start: the process started for a call reports trigger ${JSON.stringify(serving.trigger)}, expected "pipe"`,
    );
  const responsible = responsiblePath(run('sudo', ['launchctl', 'procinfo', String(serving.pid)]));
  if (responsible === null || canonical(responsible) !== canonical(paths.helperBinary))
    throw new Error(
      `call start: macOS holds ${responsible} responsible for the process started for a call, expected ${paths.helperBinary}`,
    );
  const after = census();
  if (JSON.stringify(after) !== JSON.stringify(before))
    throw new Error(
      `call start: a call's start changed what is registered: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`,
    );
  console.log(
    `call start: the server program started for a call (pid ${serving.pid}) is held responsible itself and registered nothing`,
  );
}

export function startAtLogin(paths, home, chosen) {
  const result = spawnSync(
    paths.helperBinary,
    [paths.brainCli, 'start-at-login', chosen, '--format', 'json'],
    {
      encoding: 'utf8',
      timeout: STEP_TIMEOUT_MS,
      env: {
        ...process.env,
        HOME: home,
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: plistValue(paths.menuBar, 'OKChannel'),
      },
    },
  );
  if (result.error) throw new Error(`start-at-login ${chosen}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(
      `start-at-login ${chosen} exited ${result.status}: ${result.stdout}${result.stderr}`,
    );
  return JSON.parse(result.stdout);
}

async function launcherInCensus(launcherId, wanted, deadline) {
  let state = 'missing';
  for (;;) {
    state = loginItemState(run('sudo', ['sfltool', 'dumpbtm']), launcherId);
    if (wanted(state) || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function loginItemReadback(paths, home = homedir()) {
  const appId = plistValue(paths.app, 'CFBundleIdentifier');
  const launcherId = plistValue(paths.launcher, 'CFBundleIdentifier');
  const hostPaths = backgroundHostPaths(
    { userHomeDirName: plistValue(paths.menuBar, 'OKUserHomeDirName') },
    home,
  );
  const settings = thisComputersSettingsFile(hostPaths).path;
  mkdirSync(hostPaths.stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(settings, 'background:\n  showIcon: true\n', { mode: 0o600 });
  let registered = null;
  for (const chosen of ['background', 'app', 'off', 'background']) {
    const answer = startAtLogin(paths, home, chosen);
    const on = chosen !== 'off';
    const expected = { chosen, system: on ? 'registered' : 'not_registered' };
    if (answer.chosen !== expected.chosen || answer.system !== expected.system)
      throw new Error(
        `start-at-login ${chosen} answered ${JSON.stringify(answer)}, expected ${JSON.stringify(expected)}`,
      );
    const deadline = Date.now() + 60_000;
    const state = await launcherInCensus(
      launcherId,
      (current) => (on ? current === 'enabled' : current !== 'enabled'),
      deadline,
    );
    if (on ? state !== 'enabled' : state === 'enabled')
      throw new Error(
        `after start-at-login ${chosen}, the login item for ${launcherId} is ${state}`,
      );
    const census = productRegistrations(run('sudo', ['sfltool', 'dumpbtm']), appId);
    if (chosen === 'app' && JSON.stringify(census) !== JSON.stringify(registered))
      throw new Error(
        `switching from background to app changed what is registered: before ${JSON.stringify(registered)}, after ${JSON.stringify(census)}`,
      );
    registered = census;
    console.log(`login item: start-at-login ${chosen} leaves ${launcherId} ${state}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const bundleOnly = args[0] === '--bundle-only';
  const [app, productName] = bundleOnly ? args.slice(1) : args;
  if (!app || !productName)
    throw new Error('usage: post-sign-smoke.mjs [--bundle-only] <app> <product>');
  const paths = bundlePaths(app, productName);
  noLaunchEntry(paths);
  const iconProblems = menuBarIconProblems(paths);
  if (iconProblems.length > 0)
    throw new Error(`the menu-bar app's icon: ${iconProblems.join('; ')}`);
  console.log("icon: the menu-bar app carries the app's own icon for its notifications");
  if (bundleOnly) return;
  checkSignatures(paths);
  checkAppLinks(paths, productName);
  keychainRoundTrip(paths, `${plistValue(paths.app, 'CFBundleIdentifier')}.post-sign-smoke`);
  await registrationReadback(paths);
}

export async function registrationReadback(paths, home = homedir()) {
  await loginItemReadback(paths, home);
  try {
    await callStartReadback(paths, home);
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    throw new Error(
      `the call-start readback's control request failed (${error.code}): ${error.message}`,
      {
        cause: error,
      },
    );
  }
}

export { loginItemReadback as __test_loginItemReadback };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
