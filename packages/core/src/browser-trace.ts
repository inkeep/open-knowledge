import { telemetryUrlRoute } from './cloud-page-route.ts';
import { BROWSER_FAMILIES, OS_FAMILIES, userAgentLabel } from './user-agent.ts';

export const BROWSER_TRACE_TOKEN = /^[A-Za-z0-9][\w.:-]{0,127}$/;
const STATUS_TEXT = /^[A-Za-z][A-Za-z ]{0,39}$/;
const SPAN_NAME = /^(?:ok\.[\w.-]{1,120}|(?:HTTP )?[A-Z_]{3,8}|CORS Preflight|click|submit)$/;
const REDACTED_SPAN_NAME = 'redacted';

export type BrowserTraceAttributeKind = 'token' | 'number' | 'url' | 'user-agent' | 'status-text';

export const BROWSER_TRACE_ATTRIBUTES: ReadonlyMap<string, BrowserTraceAttributeKind> = new Map([
  ['component', 'token'],
  ['http.method', 'token'],
  ['http.request.method', 'token'],
  ['http.request.method_original', 'token'],
  ['http.url', 'url'],
  ['url.full', 'url'],
  ['http.host', 'token'],
  ['http.scheme', 'token'],
  ['server.address', 'token'],
  ['server.port', 'number'],
  ['http.status_code', 'number'],
  ['http.response.status_code', 'number'],
  ['http.status_text', 'status-text'],
  ['error.type', 'token'],
  ['http.user_agent', 'user-agent'],
  ['http.request.body.size', 'number'],
  ['http.request_content_length_uncompressed', 'number'],
  ['http.response_content_length', 'number'],
  ['http.response_content_length_uncompressed', 'number'],
  ['event_type', 'token'],
  ['target_element', 'token'],
  ['exception.type', 'token'],
  ['trigger', 'token'],
  ['from', 'token'],
  ['to', 'token'],
  ['cause', 'token'],
  ['state', 'token'],
  ['refusal', 'token'],
  ['reason', 'token'],
  ['outcome', 'token'],
  ['durationMs', 'number'],
  ['elapsed_ms', 'number'],
  ['snapshotId', 'token'],
  ['armedBy', 'token'],
  ['entryType', 'token'],
  ['blockingMs', 'number'],
  ['layoutMs', 'number'],
  ['script.durationMs', 'number'],
  ['script.invokerType', 'token'],
  ['script.function', 'token'],
  ['thread.id', 'token'],
  ['mount.id', 'token'],
  ['collaboration.session.id', 'token'],
  ['ok.brain.id', 'token'],
  ['ok.brain.status.from', 'token'],
  ['ok.brain.status.to', 'token'],
  ['ok.brain.create.path', 'token'],
  ['ok.brain.create.outcome', 'token'],
  ['ok.brain.create.failure', 'token'],
  ['ok.brain.create.abandon_reason', 'token'],
  ['ok.brain.create.request_ms', 'number'],
  ['ok.brain.create.ready_ms', 'number'],
  ['ok.cloud.asset_link.target', 'token'],
  ['ok.bug_report.renderer_outcome', 'token'],
  ['ok.bug_report.request_seq', 'number'],
  ['ok.bug_report.zip_bytes', 'number'],
  ['ok.bug_report.include_screenshot', 'token'],
  ['ok.bug_report.attempt', 'number'],
  ['ok.language.from', 'token'],
  ['ok.language.to', 'token'],
  ['saved_theme.pair', 'token'],
]);

const USER_AGENT_LABEL = new RegExp(
  `^(?:Other|${BROWSER_FAMILIES.map(([, name]) => name).join('|')})(?: [0-9]+)?(?: on (?:${OS_FAMILIES.map(([, name]) => name).join('|')}))?$`,
);

export function browserTraceSpanName(name: string): string {
  return SPAN_NAME.test(name) ? name : REDACTED_SPAN_NAME;
}

export function browserTraceEventName(name: string): string {
  return BROWSER_TRACE_TOKEN.test(name) ? name : REDACTED_SPAN_NAME;
}

export function browserTraceAttribute(
  kind: BrowserTraceAttributeKind | undefined,
  value: unknown,
  origin: string,
): string | number | boolean | undefined {
  if (typeof value === 'number') return kind === 'token' || kind === 'number' ? value : undefined;
  if (typeof value === 'boolean') return kind === 'token' ? value : undefined;
  if (typeof value !== 'string') return undefined;
  switch (kind) {
    case 'token':
      return BROWSER_TRACE_TOKEN.test(value) ? value : undefined;
    case 'status-text':
      return STATUS_TEXT.test(value) ? value : undefined;
    case 'user-agent':
      return USER_AGENT_LABEL.test(value) ? value : userAgentLabel(value);
    case 'url':
      return telemetryUrlRoute(value, origin);
    default:
      return undefined;
  }
}
