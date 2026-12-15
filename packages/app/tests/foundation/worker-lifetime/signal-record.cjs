const { ChildProcess } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { format } = require('node:util');

const recordPath = process.env.OK_TEST_SIGNAL_RECORD;

if (recordPath !== undefined && recordPath !== '') {
  const held = new Set();
  const record = (entry) =>
    appendFileSync(
      recordPath,
      `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`,
    );

  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    held.add(this);
    return result;
  };

  const heldUnreaped = (pid) => {
    for (const child of held) {
      if (child.pid === pid) return child.exitCode === null && child.signalCode === null;
    }
    return false;
  };

  const kill = process.kill;
  process.kill = (target, signal) => {
    record({
      kind: 'signal',
      target,
      signal: signal ?? 'SIGTERM',
      self: target === process.pid,
      heldUnreaped: Number.isInteger(target) && heldUnreaped(Math.abs(target)),
    });
    return kill.call(process, target, signal);
  };

  const warn = console.warn;
  console.warn = (...args) => {
    record({ kind: 'warn', text: format(...args) });
    warn.apply(console, args);
  };
}
