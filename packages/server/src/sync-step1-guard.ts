import {
  type Hocuspocus,
  IncomingMessage,
  MessageType,
  type WebSocketLike,
} from '@hocuspocus/server';
import { messageYjsSyncStep1 } from 'y-protocols/sync';

const AUTH_PERMISSION_DENIED = 1;
const perDocBurst = 24;
const docIntervalMs = 2_000;
const socketBurst = 120;
const socketIntervalMs = 50;
const maxTrackedDocs = 256;
const maxPendingAddresses = 256;
const maxPendingBytes = 4 * 1024 * 1024;
const maxBufferedBytes = 8 * 1024 * 1024;
const bufferPollMs = 250;

interface PendingSync {
  readonly rawAddress: string;
  readonly documentPath: string;
  readonly isFirstSync: boolean;
  frame: Uint8Array;
}

function inspect(frame: Uint8Array, direction: 'incoming' | 'outgoing') {
  try {
    const message = new IncomingMessage(frame);
    const rawAddress = message.readVarString();
    const type = message.readVarUint();
    if (type === MessageType.CLOSE) return { rawAddress, retire: true };
    if (direction === 'outgoing') {
      if (type !== MessageType.Auth) return { rawAddress, retire: false, served: true };
      if (message.readVarUint() === AUTH_PERMISSION_DENIED) return { rawAddress, retire: false };
      return;
    }
    if (type !== MessageType.Sync && type !== MessageType.SyncReply) return;
    if (message.readVarUint() !== messageYjsSyncStep1) return;
    const vector = new IncomingMessage(message.readVarUint8Array());
    const clients = vector.readVarUint();
    for (let i = 0; i < clients; i++) {
      vector.readVarUint();
      vector.readVarUint();
    }
    return { rawAddress, retire: false };
  } catch {
    return undefined;
  }
}

export function installSyncStep1Guard(
  hocuspocus: Hocuspocus,
  { now = () => performance.now() } = {},
) {
  const originalHandleConnection = hocuspocus.handleConnection.bind(hocuspocus);
  hocuspocus.handleConnection = (...args) => {
    const socket: WebSocketLike = args[0];
    const previousSend = socket.send;
    const clientConnection = originalHandleConnection(...args);
    const originalHandleMessage = clientConnection.handleMessage.bind(clientConnection);
    const originalHandleClose = clientConnection.handleClose.bind(clientConnection);
    const buckets = new Map<string, number>();
    const pending = new Map<string, PendingSync>();
    const seenAddresses = new Set<string>();
    const servedAddresses = new Set<string>();
    let pendingBytes = 0;
    let socketFullAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = Infinity;
    let closed = false;

    function select(time: number): PendingSync | number {
      const buffered = 'bufferedAmount' in socket ? socket.bufferedAmount : undefined;
      if (typeof buffered === 'number' && buffered > maxBufferedBytes) return bufferPollMs;
      const socketWait = socketFullAt - time - (socketBurst - 1) * socketIntervalMs;
      if (socketWait > 0) return socketWait;
      const pageWaits = new Map<string, boolean>();
      let earliest = Infinity;
      let repeat: PendingSync | undefined;
      for (const entry of pending.values()) {
        const waits = pageWaits.get(entry.documentPath);
        if (waits === false) continue;
        if (entry.isFirstSync) return entry;
        if (waits) continue;
        const fullAt = buckets.get(entry.documentPath) ?? time;
        const wait = fullAt - time - (perDocBurst - 1) * docIntervalMs;
        pageWaits.set(entry.documentPath, wait > 0);
        if (wait > 0) {
          earliest = Math.min(earliest, wait);
          continue;
        }
        repeat ??= entry;
      }
      return repeat ?? earliest;
    }

    function remove(entry: PendingSync) {
      pending.delete(entry.rawAddress);
      pendingBytes -= entry.frame.byteLength;
    }

    function dispatch(entry: PendingSync, time: number) {
      remove(entry);
      seenAddresses.add(entry.rawAddress);
      charge(entry.documentPath, time);
      originalHandleMessage(entry.frame);
    }

    function overBudget() {
      return pending.size > maxPendingAddresses || pendingBytes > maxPendingBytes;
    }

    function fit(time: number) {
      for (const entry of pending.values()) {
        if (!overBudget()) return false;
        if (!entry.isFirstSync) remove(entry);
      }
      let sent = false;
      for (const entry of pending.values()) {
        if (closed || !overBudget()) break;
        dispatch(entry, time);
        sent = true;
      }
      return sent;
    }

    function charge(documentPath: string, time: number) {
      socketFullAt = Math.max(time, socketFullAt) + socketIntervalMs;
      const fullAt = buckets.get(documentPath) ?? time;
      buckets.set(documentPath, Math.max(time, fullAt) + docIntervalMs);
      if (buckets.size <= maxTrackedDocs) return;
      let earliest = Infinity;
      let victim = documentPath;
      for (const [name, refill] of buckets) {
        if (refill < earliest) {
          victim = name;
          earliest = refill;
        }
      }
      buckets.delete(victim);
    }

    function disarm() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      due = Infinity;
    }

    function drain() {
      while (pending.size > 0) {
        const time = now();
        const next = select(time);
        if (typeof next === 'number') {
          if (fit(time)) continue;
          if (due > time && due <= time + next) return;
          disarm();
          due = time + next;
          timer = setTimeout(() => {
            timer = undefined;
            due = Infinity;
            drain();
          }, Math.ceil(next));
          return;
        }
        dispatch(next, time);
      }
      disarm();
    }

    function retire(rawAddress: string) {
      const entry = pending.get(rawAddress);
      if (entry) remove(entry);
      seenAddresses.delete(rawAddress);
      servedAddresses.delete(rawAddress);
      if (pending.size === 0) disarm();
    }

    socket.send = (...args) => {
      const [data] = args;
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : undefined;
      if (bytes) {
        const header = inspect(bytes, 'outgoing');
        if (header?.served) servedAddresses.add(header.rawAddress);
        else if (header && (header.retire || !servedAddresses.has(header.rawAddress)))
          retire(header.rawAddress);
      }
      return Reflect.apply(previousSend, socket, args);
    };

    clientConnection.handleClose = (event) => {
      if (!closed) {
        closed = true;
        disarm();
        pending.clear();
        pendingBytes = 0;
        buckets.clear();
        seenAddresses.clear();
        servedAddresses.clear();
        socket.send = previousSend;
      }
      return originalHandleClose(event);
    };
    clientConnection.handleMessage = (frame) => {
      if (closed) return;
      const header = inspect(frame, 'incoming');
      if (!header || header.retire) {
        if (header) retire(header.rawAddress);
        return originalHandleMessage(frame);
      }
      clientConnection.lastMessageReceivedAt = Date.now();
      const { rawAddress } = header;
      const waiting = pending.get(rawAddress);
      if (waiting) {
        pendingBytes += frame.byteLength - waiting.frame.byteLength;
        waiting.frame = frame;
        return drain();
      }
      if (pending.size) drain();
      if (closed) return;
      const separator = rawAddress.indexOf('\0');
      const documentPath = separator < 0 ? rawAddress : rawAddress.slice(0, separator);
      pending.set(rawAddress, {
        rawAddress,
        documentPath,
        frame,
        isFirstSync: !seenAddresses.has(rawAddress),
      });
      pendingBytes += frame.byteLength;
      drain();
    };
    return clientConnection;
  };
}
