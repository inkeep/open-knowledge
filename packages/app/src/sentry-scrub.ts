import { cloudPageRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import { type DocRoute, parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { BROWSER_FAMILIES, OS_FAMILIES } from '@inkeep/openknowledge-core/user-agent';
import type {
  Breadcrumb,
  BreadcrumbHint,
  EventHint,
  Exception,
  Event as SentryEvent,
} from '@sentry/react';

const URL_SCHEME = String.raw`\b[a-z][a-z\d+.-]*:\/\/`;
const URL_STARTS = new RegExp(URL_SCHEME, 'giu');
const URL_PIECES = new RegExp(String.raw`(?:^\/|${URL_SCHEME})(?:(?!${URL_SCHEME})[\s\S])*`, 'giu');
const URL_CHARACTER = /[^\s"<>]/;
const URL_LAST_CHARACTER = /[^\s"'<>.,:;!?)\]}]/;
const WHOLE_URL = new RegExp(String.raw`^(?:${URL_SCHEME}|\/)\S*$`, 'i');
const QUERY_AND_FRAGMENT = /[?#][\s\S]*$/;
const DROPPED_KEYS =
  /^(?:lcp\.(?:element|id|url)|cls\.source\.\d+|browser\.script\.invoker|(?:url|http)\.(?:query|fragment))$/;
const PLAIN_CLASS_NAME = /^[a-z][a-z\d_-]*$/i;
const MAX_ELEMENT_DEPTH = 5;
const MAX_ERROR_CAUSES = 5;
const UNSPACED_SCRIPTS = [
  'Han',
  'Hiragana',
  'Katakana',
  'Thai',
  'Lao',
  'Khmer',
  'Myanmar',
  'Tibetan',
].map((script) => `\\p{Script=${script}}`);
const SPACED_WORD_CHARACTER = `(?:(?![${UNSPACED_SCRIPTS.join('')}])[\\p{L}\\p{N}_])`;
const SPACED_WORD_BEFORE = new RegExp(`${SPACED_WORD_CHARACTER}$`, 'u');
const SPACED_WORD_AFTER = new RegExp(`^${SPACED_WORD_CHARACTER}`, 'u');
const REDACTED_NAME = '[page]';
const REDACTED = '[redacted]';
const IDENTIFIER = String.raw`[A-Za-z_$][\w$.]*`;
const ERROR_NAME = /^[A-Za-z_$][\w$]*$/;
const ENGINE_MESSAGES = [
  String.raw`Cannot read properties of (?:undefined|null) \(reading '${IDENTIFIER}'\)`,
  String.raw`Cannot set properties of (?:undefined|null) \(setting '${IDENTIFIER}'\)`,
  String.raw`${IDENTIFIER} is not a function`,
  String.raw`${IDENTIFIER} is not defined`,
  String.raw`undefined is not an object \(evaluating '${IDENTIFIER}'\)`,
  String.raw`can't access property "${IDENTIFIER}", ${IDENTIFIER} is (?:undefined|null)`,
  'Failed to fetch',
  'Load failed',
  String.raw`NetworkError when attempting to fetch resource\.`,
].map((template) => new RegExp(`^${template}$`));
const CHILD_SOURCE = /^(cause|error|suppressed|errors)(?:\[(\d+)\])?$/;

type Span = { readonly start: number; readonly end: number };
type KnownName = { readonly name: string; readonly forms: readonly string[] };

// precedent #project-scope-as-one-unit app-wide: names any project addressed stay redacted from Sentry for the page's lifetime, so a later error cannot name a page the session left
const knownNames = new Set<string>();
// precedent #project-scope-as-one-unit app-wide: the names of knownNames with the forms each is written in, longest name first
const namesLongestFirst: KnownName[] = [];

function rememberName(name: string): void {
  if (name.length === 0 || knownNames.has(name)) return;
  const forms = [...new Set([name, encodeURI(name), encodeURIComponent(name)])];
  const shorter = namesLongestFirst.findIndex((known) => known.name.length < name.length);
  namesLongestFirst.splice(shorter === -1 ? namesLongestFirst.length : shorter, 0, { name, forms });
  knownNames.add(name);
}

function rememberPath(path: string): void {
  const trimmed = path.replace(/\/+$/, '');
  rememberName(trimmed);
  for (const segment of trimmed.split('/')) {
    rememberName(segment);
    rememberName(segment.replace(/\.[^.]+$/, ''));
  }
}

function routePath(route: DocRoute | null): string | null {
  switch (route?.kind) {
    case 'doc':
      return route.path;
    case 'artifact':
      return route.documentPath;
    case 'folder':
      return route.folderPath;
    case 'asset':
      return route.assetPath;
    case 'skills':
      return route.documentPath ?? null;
    case 'skill-file':
    case 'skill-preview':
      return route.segments.join('/');
    case 'root':
    case undefined:
      return null;
  }
}

function rememberAddressedPath(url: unknown): void {
  if (typeof url !== 'string') return;
  const fragmentStart = url.indexOf('#');
  if (fragmentStart === -1) return;
  const path = routePath(parseDocRoute(url.slice(fragmentStart)));
  if (path) rememberPath(path);
}

function rememberErrorPaths(error: unknown): void {
  let current = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSES && current instanceof Error; depth += 1) {
    if ('documentPath' in current && typeof current.documentPath === 'string')
      rememberPath(current.documentPath);
    current = current.cause;
  }
}

function isPlainRecord(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function standsAlone(text: string, start: number, end: number): boolean {
  return (
    !SPACED_WORD_BEFORE.test(text.slice(Math.max(0, start - 2), start)) &&
    !SPACED_WORD_AFTER.test(text.slice(end, end + 2))
  );
}

function nextName(text: string, forms: readonly string[], from: number): Span | undefined {
  let next: Span | undefined;
  for (const form of forms) {
    for (
      let start = text.indexOf(form, from);
      start !== -1 && (next === undefined || start < next.start);
      start = text.indexOf(form, start + 1)
    ) {
      if (standsAlone(text, start, start + form.length)) {
        next = { start, end: start + form.length };
        break;
      }
    }
  }
  return next;
}

function redactNames(text: string): string {
  let redacted = text;
  for (const { forms } of namesLongestFirst) {
    let replaced = '';
    let end = 0;
    for (
      let name = nextName(redacted, forms, 0);
      name !== undefined;
      name = nextName(redacted, forms, end)
    ) {
      replaced += redacted.slice(end, name.start) + REDACTED_NAME;
      end = name.end;
    }
    redacted = replaced + redacted.slice(end);
  }
  return redacted;
}

function nameEnds(text: string): ReadonlyMap<number, number> {
  const ends = new Map<number, number>();
  for (const { forms } of namesLongestFirst) {
    for (
      let name = nextName(text, forms, 0);
      name !== undefined;
      name = nextName(text, forms, name.start + 1)
    ) {
      if (!ends.has(name.start)) ends.set(name.start, name.end);
    }
  }
  return ends;
}

function urlEnd(text: string, from: number, names: ReadonlyMap<number, number>): number {
  let end = from;
  let at = from;
  while (at < text.length) {
    const nameEnd = names.get(at);
    if (nameEnd !== undefined) {
      at = nameEnd;
      end = at;
    } else if (URL_LAST_CHARACTER.test(text.charAt(at))) {
      at += 1;
      end = at;
    } else if (URL_CHARACTER.test(text.charAt(at))) {
      at += 1;
    } else {
      break;
    }
  }
  return end;
}

function urlRuns(text: string): Span[] {
  if (WHOLE_URL.test(text)) return [{ start: 0, end: text.length }];
  const runs: Span[] = [];
  let names: ReadonlyMap<number, number> | undefined;
  for (const { 0: scheme, index: start } of text.matchAll(URL_STARTS)) {
    if (start < (runs.at(-1)?.end ?? 0)) continue;
    names ??= nameEnds(text);
    const end = urlEnd(text, start + scheme.length, names);
    if (end > start + scheme.length) runs.push({ start, end });
  }
  return runs;
}

function isRouteLabel(piece: string): boolean {
  return piece.startsWith('/') || URL.parse(piece)?.origin === location.origin;
}

function redactText(text: string): string {
  let redacted = '';
  let end = 0;
  for (const run of urlRuns(text)) {
    for (const { 0: piece, index } of text.slice(run.start, run.end).matchAll(URL_PIECES)) {
      if (!isRouteLabel(piece)) continue;
      const start = run.start + index;
      redacted += redactNames(text.slice(end, start)) + piece;
      end = start + piece.length;
    }
  }
  return redacted + redactNames(text.slice(end));
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (isPlainRecord(value)) return redactRecord(value);
  return value;
}

function redactRecord(record: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, redactValue(item)]));
}

function routeOf(piece: string): string {
  if (piece.startsWith('/')) return cloudPageRoute(piece);
  const url = URL.parse(piece);
  if (url === null || url.origin !== location.origin) return piece;
  return `${url.origin}${cloudPageRoute(url.pathname)}`;
}

function scrubText(text: string): string {
  let scrubbed = '';
  let end = 0;
  for (const run of urlRuns(text)) {
    const url = text.slice(run.start, run.end).replace(QUERY_AND_FRAGMENT, '');
    scrubbed += text.slice(end, run.start) + url.replace(URL_PIECES, routeOf);
    end = run.end;
  }
  return scrubbed + text.slice(end);
}

function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (isPlainRecord(value)) return scrubRecord(value);
  return value;
}

function scrubRecord(record: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => !DROPPED_KEYS.test(key))
      .map(([key, value]) => [key, scrubValue(value)]),
  );
}

function redactBreadcrumbText(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    ...(breadcrumb.message !== undefined && { message: redactText(breadcrumb.message) }),
    ...(breadcrumb.data !== undefined && { data: redactRecord(breadcrumb.data) }),
  };
}

function elementPath(target: unknown): string | undefined {
  const parts: string[] = [];
  let element = target instanceof Element ? target : null;
  while (element && parts.length < MAX_ELEMENT_DEPTH) {
    const classes = [...element.classList].filter((name) => PLAIN_CLASS_NAME.test(name));
    parts.unshift([element.tagName.toLowerCase(), ...classes].join('.'));
    element = element.parentElement;
  }
  return parts.length > 0 ? parts.join(' > ') : undefined;
}

export function userAgentFamily(userAgent: string): string {
  const browser = BROWSER_FAMILIES.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Other';
  const system = OS_FAMILIES.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Other';
  return `${browser}/${system}`;
}

function isEngineMessage(text: string): boolean {
  return ENGINE_MESSAGES.some((template) => template.test(text));
}

function exceptionValue(exception: Exception): string | undefined {
  const { value, type } = exception;
  if (value === undefined || isEngineMessage(value)) return value;
  return `${REDACTED} (${type !== undefined && ERROR_NAME.test(type) ? type : 'Error'})`;
}

function childOf(parent: unknown, source: string | undefined): unknown {
  const match = source === undefined ? null : CHILD_SOURCE.exec(source);
  if (match === null || !(parent instanceof Error)) return undefined;
  const [, key = '', index] = match;
  const child: unknown = Reflect.get(parent, key);
  return index === undefined ? child : Array.isArray(child) ? child[Number(index)] : undefined;
}

function originalErrors(values: readonly Exception[], original: unknown): unknown[] {
  const byId = new Map<number, unknown>();
  const errorAt = (index: number): unknown => {
    const mechanism = values[index]?.mechanism;
    const id = mechanism?.exception_id;
    if (id === undefined) return index === values.length - 1 ? original : undefined;
    if (byId.has(id)) return byId.get(id);
    byId.set(id, undefined);
    const parentIndex = values.findIndex(
      (value) => value.mechanism?.exception_id === mechanism?.parent_id,
    );
    const error =
      mechanism?.parent_id === undefined
        ? original
        : childOf(parentIndex === -1 ? undefined : errorAt(parentIndex), mechanism?.source);
    byId.set(id, error);
    return error;
  };
  return values.map((_value, index) => errorAt(index));
}

function withoutMessageFrames(exception: Exception, error: unknown): Exception {
  const frames = exception.stacktrace?.frames;
  if (frames === undefined) return exception;
  if (!(error instanceof Error))
    return { ...exception, stacktrace: { ...exception.stacktrace, frames: [] } };
  const { message } = error;
  if (message === '') return exception;
  const kept = frames.filter(
    ({ filename, lineno, colno }) =>
      filename === undefined ||
      !message.includes([filename, lineno, colno].filter((part) => part !== undefined).join(':')),
  );
  return kept.length === frames.length
    ? exception
    : { ...exception, stacktrace: { ...exception.stacktrace, frames: kept } };
}

function withUserAgentFamily(request: SentryEvent['request']): SentryEvent['request'] {
  if (request?.headers === undefined) return request;
  return {
    ...request,
    headers: Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [
        name,
        name.toLowerCase() === 'user-agent' ? userAgentFamily(value) : value,
      ]),
    ),
  };
}

export function scrubEvent<E extends SentryEvent>(event: E, hint?: EventHint): E {
  rememberAddressedPath(location.href);
  rememberErrorPaths(hint?.originalException);
  const scrubbed = scrubRecord(event) as E;
  const request = withUserAgentFamily(scrubbed.request);
  if (scrubbed.type === 'transaction')
    return { ...scrubbed, ...(request !== undefined && { request }), breadcrumbs: undefined };
  const values = event.exception?.values;
  const errors = values === undefined ? [] : originalErrors(values, hint?.originalException);
  return {
    ...scrubbed,
    extra: undefined,
    ...(request !== undefined && { request }),
    ...(scrubbed.message !== undefined && {
      message: isEngineMessage(scrubbed.message) ? scrubbed.message : REDACTED,
    }),
    ...(scrubbed.logentry !== undefined && { logentry: { message: REDACTED } }),
    ...(scrubbed.exception?.values !== undefined && {
      exception: {
        ...scrubbed.exception,
        values: scrubbed.exception.values.map((exception, index) => {
          const kept = withoutMessageFrames(exception, errors[index]);
          const value = exceptionValue(kept);
          return value === undefined ? kept : { ...kept, value };
        }),
      },
    }),
    ...(scrubbed.breadcrumbs !== undefined && {
      breadcrumbs: scrubbed.breadcrumbs.map(redactBreadcrumbText),
    }),
  };
}

export function scrubBreadcrumb(breadcrumb: Breadcrumb, hint?: BreadcrumbHint): Breadcrumb {
  if (breadcrumb.category === 'console') {
    return {
      category: breadcrumb.category,
      level: breadcrumb.level,
      timestamp: breadcrumb.timestamp,
    };
  }
  rememberAddressedPath(location.href);
  rememberAddressedPath(breadcrumb.data?.from);
  rememberAddressedPath(breadcrumb.data?.to);
  if (!breadcrumb.category?.startsWith('ui.')) return breadcrumb;
  const target: unknown = hint?.event instanceof Event ? hint.event.target : hint?.event;
  return { ...breadcrumb, message: elementPath(target) };
}
