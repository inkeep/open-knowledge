import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test, vi } from 'vitest';
import { resetCloudStartupForTests, startEarlyCollaboration } from './cloud-startup';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { FakeCollabSocket } from './fake-collab-socket.test-helper';
import { bindPageAccount, resetPageAccountForTests } from './page-account';

const url = 'wss://app.example.test/brains/brn_0123456789abcdef/collab';

function openSwitchSocket() {
  const server = parseCloudServer('https://app.example.test');
  const brainId = parseCloudBrainId('brn_0123456789abcdef');
  if (!server || !brainId) throw new Error('Invalid test brain');
  let socket: FakeCollabSocket | undefined;
  class SwitchSocket extends FakeCollabSocket {
    constructor(url: string) {
      super(url);
      socket = this;
    }
  }
  vi.stubGlobal('WebSocket', SwitchSocket);
  onTestFinished(() => {
    resetCloudStartupForTests();
    resetPageAccountForTests();
    vi.unstubAllGlobals();
  });
  bindPageAccount('usr_1');
  startEarlyCollaboration({
    host: 'cloud',
    brainId,
    account: { server, accountId: 'usr_1' },
    workspaceId: 'acme',
  });
  if (!socket) throw new Error('No early socket');
  return socket;
}

test('only one session for the matching brain gets the early socket identity', () => {
  const socket = openSwitchSocket();
  const other = new CollaborationSession(
    url.replace('abcdef', 'abcdee'),
    new CollaborationLifecycle(),
  );
  const first = new CollaborationSession(url, new CollaborationLifecycle());
  const second = new CollaborationSession(url, new CollaborationLifecycle());
  try {
    expect(first.websocket.configuration.url).toBe(socket.url);
    expect(new Set([other.id, first.id, second.id]).size).toBe(3);
    expect(new Set([other.traceId, first.traceId, second.traceId]).size).toBe(3);
  } finally {
    other.dispose();
    first.dispose();
    second.dispose();
  }
});

test('a failed early connection leaves its trace behind', () => {
  const socket = openSwitchSocket();
  socket.close();
  const session = new CollaborationSession(url, new CollaborationLifecycle());
  try {
    expect(session.websocket.configuration.url).not.toBe(socket.url);
  } finally {
    session.dispose();
  }
});

test.each(['normal', 'brain switch', 'switch before tracing loads'])(
  '%s session exports a span on the socket trace before disposal',
  async (mode) => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.disable();
    context.disable();
    propagation.disable();
    const pending = mode === 'switch before tracing loads' ? openSwitchSocket() : undefined;
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    const navigation = trace.getTracer('test').startSpan('navigation', {}, ROOT_CONTEXT);
    try {
      let openedUrl = pending?.url;
      const session = context.with(trace.setSpan(ROOT_CONTEXT, navigation), () => {
        if (mode === 'brain switch') openedUrl = openSwitchSocket().url;
        return new CollaborationSession(url, new CollaborationLifecycle());
      });
      onTestFinished(() => session.dispose());
      const traceparent = new URL(session.websocket.configuration.url).searchParams.get(
        'traceparent',
      );
      expect(traceparent).toBeTruthy();
      if (openedUrl) expect(openedUrl).toBe(session.websocket.configuration.url);
      expect(traceparent).not.toContain(navigation.spanContext().traceId);
      await provider.forceFlush();
      const span = exporter
        .getFinishedSpans()
        .find((item) => item.name === 'ok.collaboration.session');
      expect(span).toBeDefined();
      expect(span?.attributes['collaboration.session.id']).toBe(session.id);
      expect(traceparent).toContain(span?.spanContext().traceId);
      if (pending) expect(traceparent).toContain(span?.parentSpanContext?.spanId);
      else {
        expect(span?.parentSpanContext).toBeUndefined();
        expect(traceparent).toContain(span?.spanContext().spanId);
      }
      expect(session.traceId).toBe(span?.spanContext().traceId);
    } finally {
      navigation.end();
      await provider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    }
  },
);
