require('./port-ownership/owner-scratch-lease.cjs');
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const childProcess = require('node:child_process');
const { join } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

const read = fs.readFileSync;
const write = fs.writeFileSync;
const rename = fs.renameSync;
const append = fs.appendFileSync;
const listen = net.Server.prototype.listen;
const emit = net.Server.prototype.emit;
const spawn = childProcess.spawn;
const mode = process.env.OK_PRODUCTION_STARTUP_SCENARIO;
const records = process.env.OK_PORT_OWNERSHIP_RECORDS;
const runDir = process.env.OK_PORT_OWNERSHIP_RUN_DIR;
const startsCli = process.argv[1] === process.env.OK_PRODUCTION_STARTUP_CLI;
const isStart = startsCli && process.argv[2] === 'start';
let target;
let startedCommandPid;
let heldDrain = false;
let releasedStartup = false;

function record(event, values = {}) {
  if (records) append(records, `${JSON.stringify({ event, pid: process.pid, ...values })}\n`);
}

function lockAt(path, bytes) {
  if (typeof path !== 'string' || !path.endsWith('/server.lock')) return undefined;
  if (typeof bytes !== 'string' && !Buffer.isBuffer(bytes)) return undefined;
  try {
    return JSON.parse(bytes.toString());
  } catch {
    return undefined;
  }
}

function prepareDrainPublication(path, bytes) {
  if (mode !== 'boot-error' || !isStart || heldDrain || !runDir) return;
  const lock = lockAt(path, bytes);
  if (!lock || lock.pid !== process.pid || lock.draining !== true) return;
  write(join(runDir, 'boot-publication.json'), JSON.stringify({ path, pid: process.pid }));
  return lock;
}

function holdPublishedDrain(path, lock) {
  if (!lock) return;
  heldDrain = true;
  record('boot-drain-published', { path, lock });
  const tailLines = Number(process.env.OK_PRODUCTION_STARTUP_TAIL_LINES);
  if (!Number.isInteger(tailLines) || tailLines <= 0) {
    throw new Error('startup log tail size is not a positive integer');
  }
  write(
    2,
    Array.from({ length: tailLines + 1 }, (_, index) => `startup output ${index}\n`).join(''),
  );
  record('boot-log-tail-filled', { lines: tailLines + 1 });
  read(join(runDir, 'boot-release.fifo'));
  record('boot-drain-released');
}

fs.renameSync = function (...args) {
  const lock =
    typeof args[1] === 'string' && args[1].endsWith('/server.lock')
      ? prepareDrainPublication(args[1], read(args[0], 'utf8'))
      : undefined;
  const result = Reflect.apply(rename, this, args);
  holdPublishedDrain(args[1], lock);
  return result;
};

fs.writeFileSync = function (...args) {
  const lock = prepareDrainPublication(args[0], args[1]);
  const result = Reflect.apply(write, this, args);
  holdPublishedDrain(args[0], lock);
  return result;
};

fs.readFileSync = function (...args) {
  const bytes = Reflect.apply(read, this, args);
  if ((mode !== 'boot-error' && mode !== 'available') || releasedStartup || !runDir || isStart)
    return bytes;
  const lock = lockAt(args[0], bytes);
  if (lock === undefined || lock === null) return bytes;
  const stack = new Error().stack ?? '';
  if (!stack.includes('production-shell-readiness.ts')) return bytes;
  if (mode === 'available') {
    if (lock.port !== 0 || lock.pid !== startedCommandPid) return bytes;
    record('boot-unbound-lock-read', { lock, commandPid: startedCommandPid, stack });
    if (!fs.existsSync(join(runDir, `boot-bind-${lock.pid}.ready`))) return bytes;
    releasedStartup = true;
    write(join(runDir, 'boot-release.fifo'), 'observed');
    return bytes;
  }
  if (lock.draining !== true) return bytes;
  const publication = JSON.parse(read(join(runDir, 'boot-publication.json'), 'utf8'));
  if (publication.path !== args[0] || publication.pid !== lock.pid) return bytes;
  releasedStartup = true;
  record('boot-drain-read', { path: args[0], lock, stack });
  write(join(runDir, 'boot-release.fifo'), 'observed');
  return bytes;
};

net.Server.prototype.emit = function (event, ...values) {
  if (
    this === target &&
    mode === 'available' &&
    event === 'request' &&
    values[0].headers['openknowledge-startup-stderr'] === '1'
  ) {
    write(2, 'startup stderr after setup\n');
    record('boot-request-stderr');
  }
  if (this === target && event === 'error') {
    const error = values[0];
    record('boot-native-error', {
      code: error?.code,
      port: error?.port,
      address: error?.address,
      syscall: error?.syscall,
    });
  }
  return Reflect.apply(emit, this, [event, ...values]);
};

net.Server.prototype.listen = function (...args) {
  if (!isStart || target || !(this instanceof http.Server)) {
    return Reflect.apply(listen, this, args);
  }
  target = this;
  const first = args[0];
  const requestedPort = typeof first === 'object' && first !== null ? first.port : first;
  record('boot-bind-attempt', { requestedPort });
  this.once('listening', () => record('boot-listening', { address: this.address() }));
  if (mode === 'available' && runDir) {
    record('boot-bind-held');
    write(join(runDir, `boot-bind-${process.pid}.ready`), '');
    read(join(runDir, 'boot-release.fifo'));
    record('boot-bind-released');
  }
  if (mode === 'available' || mode === 'stop' || (mode === 'contender' && requestedPort === 0)) {
    record('boot-bind-delegated', { requestedPort });
    return Reflect.apply(listen, this, args);
  }
  const contender = net.createServer((socket) => socket.destroy());
  const port = mode === 'boot-error' ? 0 : requestedPort;
  contender.once('error', (error) => {
    record('boot-contender-refused', { code: error.code, port });
    if (mode !== 'contender' || error.code !== 'EADDRINUSE') throw error;
    Reflect.apply(listen, this, args);
  });
  Reflect.apply(listen, contender, [
    port,
    '127.0.0.1',
    () => {
      const address = contender.address();
      if (!address || typeof address === 'string') throw new Error('contender has no TCP address');
      contender.unref();
      record('boot-contender-listening', { port: address.port, requestedPort });
      const actualArgs =
        mode === 'boot-error'
          ? [
              typeof first === 'object' && first !== null
                ? { ...first, port: address.port, host: '127.0.0.1' }
                : address.port,
              ...args.slice(1),
            ]
          : args;
      Reflect.apply(listen, this, actualArgs);
    },
  ]);
  return this;
};

childProcess.spawn = function (...args) {
  const child = Reflect.apply(spawn, this, args);
  if (!args[1]?.[0]?.endsWith('worker-server-lifetime.cjs')) return child;
  child.on('message', (message) => {
    if (message?.type !== 'started') return;
    startedCommandPid = message.pid;
    if (mode !== 'stop' || !child.connected) return;
    record('boot-stop-request', { commandPid: message.pid });
    child.send({ type: 'stop' }, (error) => {
      record('boot-stop-delivered', { error: error === null ? null : error.message });
    });
  });
  return child;
};

syncBuiltinESMExports();
