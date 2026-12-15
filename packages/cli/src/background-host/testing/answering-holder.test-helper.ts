import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';

const ANSWERING_HOLDER = `
  const { createServer } = require('node:http');
  const { createHash } = require('node:crypto');
  const server = createServer((request, response) => response.writeHead(404).end());
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  });
  server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'));
`;

export interface HeldProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  stop(): Promise<void>;
}

function held(child: ChildProcess): HeldProcess {
  const pid = child.pid;
  if (pid === undefined) throw new Error('The test process has no pid');
  return {
    child,
    pid,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    },
  };
}

export async function startAnsweringHolder(): Promise<HeldProcess & { readonly url: string }> {
  const child = spawn(process.execPath, ['-e', ANSWERING_HOLDER], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const port = await new Promise<string>((done, fail) => {
    let text = '';
    child.stdout?.on('data', (chunk) => {
      text += String(chunk);
      if (text.includes('\n')) done(text.split('\n')[0] ?? '');
    });
    child.once('exit', (code) => fail(new Error(`answering holder exited with ${code}`)));
  });
  return { ...held(child), url: `http://127.0.0.1:${port}` };
}

export function startIdleProcess(): HeldProcess {
  return held(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
}
