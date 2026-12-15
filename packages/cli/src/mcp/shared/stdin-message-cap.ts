import { type Readable, Transform, type Writable } from 'node:stream';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { MAX_MCP_REQUEST_BYTES } from '@inkeep/openknowledge-server/brain-mcp-request-body';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  type JSONRPCErrorResponse,
  type RequestId,
  RequestIdSchema,
} from '@modelcontextprotocol/sdk/types.js';

const MAX_MEMBER_TOKEN_BYTES = 256;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

interface RefusedMessage {
  readonly id: RequestId | undefined;
  readonly bytes: number;
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function parsedToken(token: string | undefined): unknown {
  if (token === undefined) return undefined;
  try {
    return JSON.parse(token);
  } catch {
    return undefined;
  }
}

type OversizeMessage = ReturnType<typeof oversizeMessage>;

function oversizeMessage() {
  let bytes = 0;
  let depth = 0;
  let started = false;
  let stopped = false;
  let inString = false;
  let escaped = false;
  let member: 'key' | 'colon' | 'value' = 'key';
  let token: number[] | undefined;
  let tokenOverflow = false;
  let capturingKey = false;
  let keyIsId = false;
  let id: RequestId | undefined;

  const capture = (byte: number): void => {
    if (token === undefined) return;
    if (token.length >= MAX_MEMBER_TOKEN_BYTES) tokenOverflow = true;
    else token.push(byte);
  };
  const takeToken = (): string | undefined => {
    const text = token === undefined || tokenOverflow ? undefined : Buffer.from(token).toString();
    token = undefined;
    tokenOverflow = false;
    return text;
  };
  const endValue = (): void => {
    if (keyIsId) {
      const parsed = RequestIdSchema.safeParse(parsedToken(takeToken()));
      id = parsed.success ? parsed.data : undefined;
    }
    keyIsId = false;
    member = 'key';
  };
  const scan = (byte: number): void => {
    if (inString) {
      capture(byte);
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) {
        inString = false;
        if (capturingKey) {
          capturingKey = false;
          keyIsId = parsedToken(takeToken()) === 'id';
          member = 'colon';
        }
      }
      return;
    }
    if (!started) {
      if (isJsonWhitespace(byte)) return;
      started = true;
      if (byte !== 0x7b) stopped = true;
      else depth = 1;
      return;
    }
    if (depth === 1) {
      if (byte === QUOTE && member === 'key') {
        inString = true;
        capturingKey = true;
        token = [byte];
        return;
      }
      if (byte === 0x3a && member === 'colon') {
        member = 'value';
        if (keyIsId) token = [];
        return;
      }
      if (byte === 0x2c && member === 'value') {
        endValue();
        return;
      }
      if (byte === 0x7d) {
        if (member === 'value') endValue();
        stopped = true;
        return;
      }
    }
    capture(byte);
    if (byte === QUOTE) inString = true;
    else if (byte === 0x7b || byte === 0x5b) depth += 1;
    else if (byte === 0x7d || byte === 0x5d) depth -= 1;
  };
  return {
    feed(chunk: Buffer): void {
      bytes += chunk.length;
      for (const byte of chunk) {
        if (stopped) return;
        scan(byte);
      }
    },
    refused(): RefusedMessage {
      return { id, bytes };
    },
  };
}

function oversizeRefusal(id: RequestId | undefined): JSONRPCErrorResponse {
  return {
    jsonrpc: '2.0',
    ...(id === undefined ? {} : { id }),
    error: {
      code: -32000,
      message: `request-too-large: The MCP message exceeds the ${formatFileSize(MAX_MCP_REQUEST_BYTES)} (${MAX_MCP_REQUEST_BYTES}-byte) request limit, so nothing ran. Send less in one call: split a batch across calls, and send a large file the way its tool describes for large files, not inline.`,
      data: { code: 'request-too-large', retryable: false, appliedNothing: true },
    },
  };
}

function messageCap(onOversize: (refused: RefusedMessage) => void): Transform {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let dropping: OversizeMessage | undefined;
  const startDropping = (bytes: Buffer): OversizeMessage => {
    const message = oversizeMessage();
    message.feed(bytes);
    return message;
  };
  return new Transform({
    readableObjectMode: true,
    transform(chunk: Buffer, _encoding, done) {
      let rest = chunk;
      for (let newline = rest.indexOf(0x0a); newline !== -1; newline = rest.indexOf(0x0a)) {
        const segment = rest.subarray(0, newline);
        rest = rest.subarray(newline + 1);
        if (dropping === undefined && pendingBytes + segment.length <= MAX_MCP_REQUEST_BYTES) {
          this.push(Buffer.concat([...pending, segment, Buffer.from('\n')]));
        } else {
          if (dropping === undefined) {
            dropping = startDropping(Buffer.concat([...pending, segment]));
          } else {
            dropping.feed(segment);
          }
          onOversize(dropping.refused());
          dropping = undefined;
        }
        pending = [];
        pendingBytes = 0;
      }
      if (rest.length === 0) {
        done();
        return;
      }
      if (dropping !== undefined) {
        dropping.feed(rest);
      } else if (pendingBytes + rest.length > MAX_MCP_REQUEST_BYTES) {
        dropping = startDropping(Buffer.concat([...pending, rest]));
        pending = [];
        pendingBytes = 0;
      } else {
        pending.push(rest);
        pendingBytes += rest.length;
      }
      done();
    },
  });
}

function refuseOversize(
  log: (line: string) => void,
  send: (refusal: JSONRPCErrorResponse) => void,
): (refused: RefusedMessage) => void {
  return (refused) => {
    log(
      `refused a stdin MCP message of ${refused.bytes} bytes over the ${formatFileSize(MAX_MCP_REQUEST_BYTES)} request limit (${refused.id === undefined ? 'no request id found' : `request id ${JSON.stringify(refused.id)}`})`,
    );
    send(oversizeRefusal(refused.id));
  };
}

function capStdinMessages(
  source: Readable,
  onOversize: (refused: RefusedMessage) => void,
): { readonly capped: Readable; readonly release: () => void } {
  const capped = messageCap(onOversize);
  const forwardError = (err: Error): void => {
    capped.destroy(err);
  };
  source.on('error', forwardError);
  source.pipe(capped);
  return {
    capped,
    release: () => {
      source.off('error', forwardError);
      source.unpipe(capped);
    },
  };
}

class ReleasingStdioServerTransport extends StdioServerTransport {
  readonly #release: () => void;

  constructor(input: Readable, stdout: Writable | undefined, release: () => void) {
    super(input, stdout);
    this.#release = release;
  }

  sendToHost(message: JSONRPCErrorResponse): Promise<void> {
    return super.send(message);
  }

  override async close(): Promise<void> {
    this.#release();
    await super.close();
  }
}

export function createCappedStdioTransport(
  stdin: Readable,
  stdout: Writable | undefined,
  log: (line: string) => void,
): StdioServerTransport {
  const { capped, release } = capStdinMessages(
    stdin,
    refuseOversize(log, (refusal) => void transport.sendToHost(refusal)),
  );
  const transport = new ReleasingStdioServerTransport(capped, stdout, release);
  return transport;
}
