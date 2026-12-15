const { readFileSync } = require('node:fs');
const { productionShellLockPath } = require('./production-shell-readiness.ts');
const { removeAllDuringTeardown, runTeardownPhases } = require('./teardown-fs.ts');
const { killGracefully, signalTree } = require('./server-process.ts');
const { spawnWorkerServerGroupLeader } = require('./worker-server-command.ts');

const launch = JSON.parse(process.argv[2]);
let proc;
let releasing;
let finishing;
let ownerLost = !process.connected;
let terminal;
let commandExit;
let commandFailure;
let commandClose;
let commandStarted = false;
let commandPid = null;
let commandLaunchFailed = false;
let leaderHasClosed = false;
const { promise: leaderExited, resolve: resolveLeaderExited } = Promise.withResolvers();
const { promise: leaderClosed, resolve: resolveLeaderClosed } = Promise.withResolvers();
const lifetimeStartedAt = Date.now();
const ownerPid = process.ppid;
let commandSpawnedAt;
let ownerLossRecorded = false;

function ownerAlive() {
  const pid = ownerPid;
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readinessState() {
  try {
    const lock = JSON.parse(
      readFileSync(productionShellLockPath(launch.sandbox.contentDir), 'utf8'),
    );
    if (lock.draining === true) return 'lock-draining';
    if (typeof lock.port === 'number' && lock.port > 0) return 'lock-bound';
    return 'lock-pending';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'lock-missing' : 'lock-unreadable';
  }
}

function recordOwnerLoss(trigger) {
  if (ownerLossRecorded || finishing !== undefined) return;
  ownerLossRecorded = true;
  const elapsedMs = Date.now() - (commandSpawnedAt ?? lifetimeStartedAt);
  const serverPid = commandPid;
  const line = `[worker-server-lifetime] owner-loss trigger=${trigger} ownerPid=${ownerPid} ownerAlive=${String(ownerAlive())} serverPid=${String(serverPid)} elapsedMs=${elapsedMs} readiness=${readinessState()}\n`;
  try {
    process.stdout.write(line);
  } catch {}
}

function send(message) {
  if (process.connected) process.send(message, () => {});
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function commandError(error) {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    errno: error.errno,
    code: error.code,
    syscall: error.syscall,
    path: error.path,
    spawnargs: error.spawnargs,
  };
}

async function settlesBy(promise, deadlineAt) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, deadlineAt - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function joinLeaderClose(deadlineAt) {
  if (leaderHasClosed || (await settlesBy(leaderClosed, deadlineAt))) return;
  throw new Error(
    `worker server group leader ${proc.pid} was reaped but did not close its streams within the ${launch.stopMs}ms stop allowance`,
  );
}

async function stop(crash = false) {
  releasing ??= (async () => {
    try {
      if (proc) {
        const startedAt = Date.now();
        const graceEndsAt = startedAt + launch.reapMs;
        if (commandExit !== undefined || commandFailure !== undefined) {
          await settlesBy(leaderExited, graceEndsAt);
        } else if (crash) {
          signalTree(proc, 'SIGKILL');
        }
        await killGracefully(proc, Math.max(0, graceEndsAt - Date.now()));
        await joinLeaderClose(startedAt + launch.stopMs);
      }
      send({ type: 'stopped', terminal, error: null });
    } catch (error) {
      send({ type: 'stopped', terminal, error: describe(error) });
      throw error;
    }
  })();
  return releasing;
}

let sandboxDisowned = false;

function finish() {
  finishing ??= (async () => {
    try {
      await runTeardownPhases(
        () => stop(),
        () =>
          removeAllDuringTeardown(
            ...(sandboxDisowned ? [] : [launch.sandbox.root]),
            launch.viteCacheDir,
            launch.request.receiptDir,
            launch.serverLog.path,
          ),
      );
      send({ type: 'released', error: null });
      process.exitCode = 0;
    } catch (error) {
      process.stderr.write(`worker server lifetime release failed: ${describe(error)}\n`);
      send({ type: 'released', error: describe(error) });
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect();
    }
  })();
  return finishing;
}

function announceCommand(pid) {
  if (commandStarted) return;
  commandStarted = true;
  commandPid = pid;
  send({ type: 'started', pid });
}

function relayCommandEvent(message) {
  switch (message?.type) {
    case 'command-started':
      announceCommand(message.pid);
      return;
    case 'command-error':
      commandFailure = { status: message.status, error: message.error };
      terminal = message.status;
      send({ type: 'command-error', status: message.status, error: message.error });
      void stop().catch(() => finish());
      return;
    case 'command-exit':
      commandExit = { code: message.code, signal: message.signal };
      terminal = commandExit;
      send({ type: 'command-exit', ...commandExit });
      void stop().catch(() => finish());
      return;
    case 'command-close':
      commandClose = { code: message.code, signal: message.signal };
      return;
    case 'launch-error':
      commandLaunchFailed = true;
      send({ type: 'launch-error', message: message.message });
      void stop().catch(() => finish());
      return;
    default:
      process.stderr.write('worker server group leader sent an invalid message\n');
  }
}

function settleLeaderClose(code, signal) {
  if (!commandLaunchFailed) {
    announceCommand(null);
    if (commandExit === undefined && commandFailure === undefined) {
      commandExit = { code, signal };
      terminal = commandExit;
      send({ type: 'command-exit', ...commandExit });
    }
    commandClose ??= commandExit ?? commandFailure?.status ?? { code, signal };
    terminal = commandClose;
    send({ type: 'command-close', ...commandClose });
  }
  leaderHasClosed = true;
  resolveLeaderExited();
  resolveLeaderClosed();
}

process.once('disconnect', () => {
  ownerLost = true;
  recordOwnerLoss('ipc-disconnect');
  void finish();
});
process.on('message', (message) => {
  if (message?.type === 'stop') void stop().catch(() => finish());
  else if (message?.type === 'crash') void stop(true).catch(() => finish());
  else if (message?.type === 'disown-sandbox') sandboxDisowned = true;
  else if (message?.type === 'release') void finish();
  else {
    process.stderr.write('worker server lifetime received an invalid control message\n');
    void finish();
  }
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    ownerLost = true;
    recordOwnerLoss(`signal-${signal}`);
    void finish();
  });
}

if (ownerLost) {
  recordOwnerLoss('owner-not-connected-at-start');
  void finish();
} else {
  try {
    proc = spawnWorkerServerGroupLeader(launch);
    commandSpawnedAt = Date.now();
    proc.on('message', relayCommandEvent);
    proc.once('error', (error) => {
      if (commandFailure === undefined) {
        announceCommand(null);
        commandFailure = {
          status: { code: proc.exitCode, signal: proc.signalCode },
          error: commandError(error),
        };
        terminal = commandFailure.status;
        send({ type: 'command-error', ...commandFailure });
      }
      void stop().catch(() => finish());
    });
    proc.once('exit', () => {
      resolveLeaderExited();
      void stop().catch(() => finish());
    });
    proc.once('close', settleLeaderClose);
  } catch (error) {
    send({ type: 'launch-error', message: describe(error) });
    void stop().catch(() => finish());
  }
}
