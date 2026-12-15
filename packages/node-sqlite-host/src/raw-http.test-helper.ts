import { connect } from 'node:net';
import { REFUSED_BODY_DRAIN_MS } from './listener.ts';

function readBody(raw: Buffer, start: number, head: string) {
  if (/\r\ntransfer-encoding: *chunked/i.test(head)) {
    const parts: Buffer[] = [];
    let offset = start;
    for (;;) {
      const lineEnd = raw.indexOf('\r\n', offset);
      if (lineEnd === -1) return undefined;
      const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('latin1'), 16);
      const dataStart = lineEnd + 2;
      if (raw.length < dataStart + size + 2) return undefined;
      if (size === 0) return { body: Buffer.concat(parts), end: dataStart + 2 };
      parts.push(raw.subarray(dataStart, dataStart + size));
      offset = dataStart + size + 2;
    }
  }
  const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? 0);
  if (raw.length < start + length) return undefined;
  return { body: raw.subarray(start, start + length), end: start + length };
}

function parseResponses(raw: Buffer) {
  const responses: { head: string; body: string }[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const split = raw.indexOf('\r\n\r\n', offset);
    if (split === -1) break;
    const head = raw.subarray(offset, split).toString('latin1');
    const read = readBody(raw, split + 4, head);
    if (read === undefined) break;
    responses.push({ head, body: read.body.toString('utf8') });
    offset = read.end;
  }
  return responses;
}

export function rawRequest(
  url: string,
  head: readonly string[],
  body: Buffer,
  after: Buffer | string = '',
) {
  const { hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  const received: Buffer[] = [];
  const socketErrors: Error[] = [];
  socket.on('data', (chunk: Buffer) => {
    received.push(chunk);
  });
  socket.on('error', (error) => {
    socketErrors.push(error);
  });
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  socket.once('connect', () => {
    socket.write([...head, `Host: ${hostname}:${port}`, '', ''].join('\r\n'));
    socket.write(body);
    socket.write(after);
  });
  const bound = REFUSED_BODY_DRAIN_MS * 2 + 5_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const leaked = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`The raw request connection stayed open past ${bound} ms`));
    }, bound);
    timer.unref();
  });
  return Promise.race([closed, leaked])
    .finally(() => clearTimeout(timer))
    .then(() => ({
      responses: parseResponses(Buffer.concat(received)),
      socketErrors,
    }));
}
