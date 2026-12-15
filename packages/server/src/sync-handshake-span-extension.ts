import type { Extension } from '@hocuspocus/server';
import {
  type Attributes,
  type Context,
  isSpanContextValid,
  context as otelContext,
  propagation,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { isSystemDoc } from './cc1-broadcast.ts';
import { registerConnectionTraceContext } from './connection-trace-registry.ts';
import { getLogger } from './logger.ts';
import { withSpanSync } from './telemetry.ts';

function extractRemoteContext(requestParameters: URLSearchParams | undefined): Context | null {
  const traceparent = requestParameters?.get('traceparent');
  if (traceparent === null || traceparent === undefined) return null;
  const carrier: Record<string, string> = { traceparent };
  const tracestate = requestParameters?.get('tracestate');
  if (tracestate !== null && tracestate !== undefined) {
    carrier.tracestate = tracestate;
  }
  return propagation.extract(ROOT_CONTEXT, carrier);
}

// oxlint-disable-next-line ok/no-raw-uuid-validator -- a mount ID is a per-editor-mount token the client mints for tracing, never stored
const MOUNT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createSyncHandshakeSpanExtension(): Extension {
  return {
    async connected({ connection, requestParameters }) {
      try {
        const remote = extractRemoteContext(requestParameters);
        if (remote === null) return;
        const spanContext = trace.getSpanContext(remote);
        if (spanContext !== undefined && isSpanContextValid(spanContext)) {
          registerConnectionTraceContext(connection, spanContext);
        }
      } catch (err) {
        getLogger('sync-handshake-span').warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'connection trace registration failed',
        );
      }
    },

    async afterLoadDocument({ documentName, requestParameters }) {
      if (isSystemDoc(documentName)) return;

      const mountId = requestParameters?.get('mountId') ?? undefined;
      const attributes: Attributes = { 'doc.name': documentName };
      if (mountId !== undefined && MOUNT_ID_PATTERN.test(mountId)) {
        attributes['mount.id'] = mountId;
      }

      try {
        const emitSpan = (): void => {
          withSpanSync('sync.handshake', { attributes }, () => {});
        };
        otelContext.with(extractRemoteContext(requestParameters) ?? ROOT_CONTEXT, emitSpan);
      } catch (err) {
        getLogger('sync-handshake-span').warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'emission failed',
        );
      }
    },
  };
}
