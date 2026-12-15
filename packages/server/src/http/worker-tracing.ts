interface RequestSpan {
  setAttribute(key: string, value: string | number | boolean): unknown;
  spanContext(): { readonly traceId: string; readonly spanId: string };
}
export interface RequestTracing {
  getActiveSpan(): RequestSpan | undefined;
}

export async function traceWorkerRequest(
  tracing: RequestTracing,
  request: Request,
  work: () => Promise<Response>,
): Promise<Response> {
  const span = tracing.getActiveSpan();
  if (!span) return work();
  const parent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
    request.headers.get('traceparent') ?? '',
  );
  if (parent && /[1-9a-f]/.test(parent[1]) && /[1-9a-f]/.test(parent[2])) {
    span.setAttribute('ok.cloud.client_trace_id', parent[1]);
    span.setAttribute('ok.cloud.client_span_id', parent[2]);
    span.setAttribute('ok.cloud.client_trace_flags', parent[3]);
  }
  const { traceId } = span.spanContext();
  const response = await work();
  if (!/[1-9a-f]/.test(traceId) || response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.set('openknowledge-trace-id', traceId);
  headers.append('server-timing', `ok-trace-id;desc="${traceId}"`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
