const { spawnWorkerServerCommand } = require('./worker-server-command.ts');

const launch = JSON.parse(process.argv[2]);

function relay(message) {
  if (!process.connected) return Promise.resolve();
  return new Promise((resolve) => {
    process.send(message, () => resolve());
  });
}

function relayedError(error) {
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

function exitAs(code, signal) {
  if (signal !== null) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
}

process.on('SIGTERM', () => undefined);

try {
  const command = spawnWorkerServerCommand(launch);
  void relay({ type: 'command-started', pid: command.pid ?? null });
  command.stdout.pipe(process.stdout, { end: false });
  command.stderr.pipe(process.stderr, { end: false });
  if (launch.serving.kind === 'production-shell') {
    command.stderr.pipe(process.stdout, { end: false });
  }
  command.once('error', (error) => {
    void relay({
      type: 'command-error',
      status: { code: command.exitCode, signal: command.signalCode },
      error: relayedError(error),
    });
  });
  command.once('exit', (code, signal) => {
    void relay({ type: 'command-exit', code, signal });
  });
  command.once('close', (code, signal) => {
    void relay({ type: 'command-close', code, signal }).then(() => exitAs(code, signal));
  });
} catch (error) {
  void relay({
    type: 'launch-error',
    message: error instanceof Error ? error.message : String(error),
  }).then(() => {
    process.exitCode = 1;
  });
}
