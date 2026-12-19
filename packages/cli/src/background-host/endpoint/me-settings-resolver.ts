import { mkdir, rm } from 'node:fs/promises';
import type { OutgoingHttpHeaders } from 'node:http';
import { dirname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type LocalEndpointState,
  type LocalMySettings,
  LocalMySettingsSchema,
  LocalSettingsThemeDeletedReader,
  type LocalSettingsThemeList,
  LocalSettingsThemeListSchema,
  UpdatedLocalMySettingsSchema,
} from '@inkeep/openknowledge-core/local-api';
import { can, PAGE_LIMIT_MAX } from '@inkeep/openknowledge-core/public-api';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { savedThemeSchemeToSave } from '@inkeep/openknowledge-core/schemas/api';
import {
  type AccountSettingsCopy,
  type AccountSettingsCopyRead,
  type AccountSettingsReading,
  accountSettingsAnswerIssues,
  accountSettingsCopyPath,
  type BackgroundHostPaths,
  readAccountSettingsAnswer,
  readAccountSettingsCopy,
  readSavedThemeRecord,
} from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_SETTINGS,
  ACCOUNT_SETTINGS_POLL_MS,
  type AccountSettingName,
  type AccountSettingsList,
  accountSettingsPollDelayMs,
  COLOUR_THEME_SETTINGS,
  markSettingsCloudUnreachable,
  type SettingsReading,
} from '@inkeep/openknowledge-core/settings';
import {
  deriveSavedThemeName,
  parseSavedThemeId,
} from '@inkeep/openknowledge-core/theme/theme-plugins';
import {
  type LocalSettingsThemeRecord,
  type LocalSettingsThemeResource,
  SETTINGS_THEME_SCHEMA_VERSION,
  SETTINGS_THEMES_PER_ACCOUNT,
} from '@inkeep/openknowledge-core/user-settings-api';
import { atomicWriteFile } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { z } from 'zod';
import type { EndpointCloud } from './cloud.ts';
import { failureCode } from './failure-code.ts';
import type { EndpointPage, LocalEndpointLogEvent } from './local-endpoint.ts';
import type {
  LocalEndpointMySettings,
  MySettingsChange,
  MySettingsChanged,
  MySettingsRead,
  MyThemeRead,
  MyThemesListed,
  MyThemesPage,
  MyThemeWrite,
  MyThemeWritten,
  ThisComputersSettings,
} from './me-settings.ts';

// oxlint-disable-next-line ok/no-hand-written-api-path -- background host proxies account settings to Cloud by path
const CLOUD_ACCOUNT_SETTINGS_PATH = '/v1/me/settings';

// oxlint-disable-next-line ok/no-hand-written-api-path -- background host proxies saved themes to Cloud by path
const CLOUD_SAVED_THEMES_PATH = '/v1/me/settings/themes';

export const ACCOUNT_SETTINGS_CALL_MS = 10_000;

const PAGE_WAIT_MARGIN_MS = 5_000;

export const MY_SETTINGS_ANSWER_MS = PUBLIC_API_CLIENT_TIMEOUT_MS - PAGE_WAIT_MARGIN_MS;

export const MY_SETTINGS_SEND_BY_MS = MY_SETTINGS_ANSWER_MS - ACCOUNT_SETTINGS_CALL_MS;

export type MySettingsDeadline = 'cloud-call' | 'answer' | 'send-by';

const DEADLINE_MS = {
  'cloud-call': ACCOUNT_SETTINGS_CALL_MS,
  answer: MY_SETTINGS_ANSWER_MS,
  'send-by': MY_SETTINGS_SEND_BY_MS,
} as const satisfies Readonly<Record<MySettingsDeadline, number>>;

const UNREACHABLE = { kind: 'state', state: 'cloud_unreachable' } as const;

const OUTCOME_UNKNOWN = { kind: 'state', state: 'outcome_unknown' } as const;

const SIGNED_OUT = { kind: 'state', state: 'signed_out' } as const;

type Who =
  | { readonly kind: 'nobody' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'account'; readonly accountId: string };

interface AccountState {
  readonly accountId: string;
  attempt: 'none' | 'reached' | 'failed';
  inDoubt: boolean;
  pass: Promise<boolean> | undefined;
  refresh: Promise<boolean> | undefined;
}

type CloudOutcome =
  | {
      readonly kind: 'answered';
      readonly status: number;
      readonly headers: OutgoingHttpHeaders;
      readonly body: Buffer;
    }
  | { readonly kind: 'unfinished' }
  | { readonly kind: 'state'; readonly state: LocalEndpointState }
  | { readonly kind: 'another-account' };

type UnusedOutcome = Exclude<CloudOutcome, { readonly kind: 'another-account' }>;

const ANOTHER_ACCOUNT = { kind: 'another-account' } as const;

type UsableCopy = Extract<AccountSettingsCopyRead, { readonly kind: 'copy' }>;
type UnusableAccountCopy = Extract<AccountSettingsCopyRead, { readonly fields: readonly string[] }>;

type UnsentState = typeof UNREACHABLE | typeof SIGNED_OUT;

type CloudAnswer = Extract<MySettingsChanged, { readonly kind: 'cloud-answer' }>;

interface CloudRequest {
  readonly method: 'GET' | 'PATCH' | 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

const READ_SETTINGS: CloudRequest = { method: 'GET', path: CLOUD_ACCOUNT_SETTINGS_PATH };

function listThemesRequest({ cursor, limit }: MyThemesPage): CloudRequest {
  return {
    method: 'GET',
    path: CLOUD_SAVED_THEMES_PATH,
    query: {
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit: String(limit) }),
    },
  };
}

function themeRequest(themeId: string): CloudRequest {
  return { method: 'GET', path: `${CLOUD_SAVED_THEMES_PATH}/${encodeURIComponent(themeId)}` };
}

function changeSettings(body: unknown): CloudRequest {
  return { method: 'PATCH', path: CLOUD_ACCOUNT_SETTINGS_PATH, body };
}

function cloudThemeRequest(write: MyThemeWrite): CloudRequest {
  switch (write.kind) {
    case 'create':
      return { method: 'POST', path: CLOUD_SAVED_THEMES_PATH, body: write.input };
    case 'replace': {
      const { themeId, ...body } = write.input;
      return {
        method: 'PUT',
        path: `${CLOUD_SAVED_THEMES_PATH}/${encodeURIComponent(themeId)}`,
        body,
      };
    }
    case 'delete': {
      const { themeId, ifMatch } = write.input;
      return {
        method: 'DELETE',
        path: `${CLOUD_SAVED_THEMES_PATH}/${encodeURIComponent(themeId)}`,
        query: { ifMatch },
      };
    }
  }
}

const ThemeUnusableShape = LocalSettingsThemeListSchema.shape.unusable.element.shape;

const ThemeReasonReader = z.object({
  id: ThemeUnusableShape.id,
  reason: ThemeUnusableShape.reason,
});

const ThemeIdReader = z.object({ id: ThemeUnusableShape.id });

const ThemeCreatedAtReader = z.object({ createdAt: z.iso.datetime() });

interface ArmedDeadline {
  readonly expired: Promise<'expired'>;
  disarm(): void;
}

export interface MySettingsResolverOptions {
  readonly cloud: EndpointCloud;
  readonly thisComputers: ThisComputersSettings;
  readonly paths: BackgroundHostPaths;
  readonly changed: () => void;
  readonly event: (fields: LocalEndpointLogEvent, message: string) => void;
  readonly armDeadline?: (deadline: MySettingsDeadline, expired: () => void) => () => void;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly random?: () => number;
  readonly now?: () => number;
}

export interface MySettingsResolver extends LocalEndpointMySettings {
  eventStreams(open: number): void;
  close(): Promise<void>;
}

function armByTimer(deadline: MySettingsDeadline, expired: () => void): () => void {
  const timer = setTimeout(expired, DEADLINE_MS[deadline]);
  timer.unref();
  return () => clearTimeout(timer);
}

function isSuccess(status: number): boolean {
  return status >= 200 && status <= 299;
}

function successBodyOf(outcome: CloudOutcome): Readonly<Record<string, unknown>> | undefined {
  if (outcome.kind !== 'answered' || !isSuccess(outcome.status)) return undefined;
  let answer: unknown;
  try {
    answer = JSON.parse(outcome.body.toString('utf8'));
  } catch {
    return undefined;
  }
  return typeof answer === 'object' && answer !== null && !Array.isArray(answer)
    ? (answer as Readonly<Record<string, unknown>>)
    : undefined;
}

function settingsAnswerOf(outcome: CloudOutcome) {
  const answer = successBodyOf(outcome);
  const reading = readAccountSettingsAnswer(answer);
  return reading === undefined ? undefined : { raw: answer, reading };
}

function createdAtOf(record: unknown): string | null {
  const read = ThemeCreatedAtReader.safeParse(record);
  return read.success ? read.data.createdAt : null;
}

function invalidThemeOf(record: unknown): LocalSettingsThemeList['unusable'] {
  const read = ThemeIdReader.safeParse(record);
  return read.success
    ? [{ id: read.data.id, reason: 'invalid', createdAt: createdAtOf(record) }]
    : [];
}

function unusableThemeOf(entry: unknown): LocalSettingsThemeList['unusable'] {
  const read = ThemeReasonReader.safeParse(entry);
  return read.success ? [{ ...read.data, createdAt: createdAtOf(entry) }] : invalidThemeOf(entry);
}

function nextCursorOf(answer: Readonly<Record<string, unknown>>): string | null | undefined {
  const { nextCursor } = answer;
  return nextCursor === null || typeof nextCursor === 'string' ? nextCursor : undefined;
}

function themeListOf(outcome: CloudOutcome): LocalSettingsThemeList | undefined {
  const answer = successBodyOf(outcome);
  if (answer === undefined || !Array.isArray(answer.items) || !Array.isArray(answer.unusable))
    return undefined;
  const nextCursor = nextCursorOf(answer);
  if (nextCursor === undefined) return undefined;
  const items = answer.items.map((item: unknown) => ({ item, theme: readSavedThemeRecord(item) }));
  return {
    items: items.flatMap(({ theme }) => theme ?? []),
    unusable: [
      ...answer.unusable.flatMap(unusableThemeOf),
      ...items.flatMap(({ item, theme }) => (theme === undefined ? invalidThemeOf(item) : [])),
    ],
    nextCursor,
  };
}

function themeListed(outcome: CloudOutcome): MyThemesListed | undefined {
  const list = themeListOf(outcome);
  if (list !== undefined) return { kind: 'list', list };
  return outcome.kind === 'answered' && outcome.status === 400
    ? { kind: 'cloud-answer', status: outcome.status, headers: outcome.headers, body: outcome.body }
    : undefined;
}

const UnusableRefusalReader = z.object({
  data: z.object({ reason: ThemeUnusableShape.reason }),
});

type UnusableThemeReason = LocalSettingsThemeList['unusable'][number]['reason'];

function unusableRefusalOf(outcome: Extract<CloudOutcome, { readonly kind: 'answered' }>): {
  readonly reason: UnusableThemeReason;
  readonly createdAt: string | null;
} {
  let answer: unknown;
  try {
    answer = JSON.parse(outcome.body.toString('utf8'));
  } catch {
    return { reason: 'invalid', createdAt: null };
  }
  const read = UnusableRefusalReader.safeParse(answer);
  return read.success
    ? { reason: read.data.data.reason, createdAt: createdAtOf(read.data.data) }
    : { reason: 'invalid', createdAt: null };
}

function themeReadOf(themeId: string, outcome: CloudOutcome): MyThemeRead | undefined {
  if (outcome.kind !== 'answered') return undefined;
  const unusable = (reason: UnusableThemeReason, createdAt: string | null): MyThemeRead => ({
    kind: 'row',
    row: { kind: 'unusable', unusable: { id: themeId, reason, createdAt }, retryable: false },
  });
  if (outcome.status === 404)
    return { kind: 'refused', refusal: { code: 'NOT_FOUND', message: 'Theme not found' } };
  if (outcome.status === 409) {
    const refusal = unusableRefusalOf(outcome);
    return unusable(refusal.reason, refusal.createdAt);
  }
  if (!isSuccess(outcome.status)) return undefined;
  const answer = successBodyOf(outcome);
  if (answer === undefined) return undefined;
  const theme = readSavedThemeRecord(answer);
  return theme === undefined
    ? unusable('invalid', createdAtOf(answer))
    : { kind: 'row', row: { kind: 'item', theme } };
}

function themeWrittenOf(write: MyThemeWrite, outcome: CloudOutcome): MyThemeWritten | undefined {
  const answer = successBodyOf(outcome);
  if (answer === undefined) return undefined;
  if (write.kind === 'delete') {
    if (answer.id !== write.input.themeId) return undefined;
    if (
      outcome.kind === 'answered' &&
      typeof answer.kind === 'string' &&
      answer.kind !== 'theme' &&
      answer.kind !== 'unusable'
    ) {
      return {
        kind: 'cloud-answer',
        status: outcome.status,
        headers: outcome.headers,
        body: outcome.body,
      };
    }
    const deleted = LocalSettingsThemeDeletedReader.safeParse(answer);
    return deleted.success ? { kind: 'written', status: 200, value: deleted.data } : undefined;
  }
  const theme = readSavedThemeRecord(answer);
  if (theme === undefined) return undefined;
  return { kind: 'written', status: write.kind === 'create' ? 201 : 200, value: theme };
}

function namesAnotherAccount(status: number, headers: OutgoingHttpHeaders): boolean {
  return (
    status === 409 &&
    headers[CLOUD_RESPONSE_HEADER.authError] === CLOUD_AUTH_ERROR.principalMismatch
  );
}

function unreadReason(outcome: UnusedOutcome): string {
  switch (outcome.kind) {
    case 'state':
      return outcome.state;
    case 'unfinished':
      return 'unfinished';
    case 'answered':
      return isSuccess(outcome.status) ? 'unusable' : `status-${outcome.status}`;
  }
}

function accountAnswer(reading: AccountSettingsReading) {
  return {
    settings: { ...reading.settings, ...reading.unrecognized },
    savedThemesInUse: reading.savedThemesInUse ?? [],
  };
}

export function copyAnswer(
  reading: AccountSettingsReading,
  mark: { readonly readAt: string } | undefined,
): LocalMySettings {
  if (mark === undefined) return LocalMySettingsSchema.parse(accountAnswer(reading));
  return LocalMySettingsSchema.parse({
    ...accountAnswer({ ...reading, ...markSettingsCloudUnreachable(reading) }),
    cloudUnreachable: mark,
  });
}

function savedThemeInSetting(name: string, value: unknown): string | undefined {
  return COLOUR_THEME_SETTINGS.some((setting) => setting === name) &&
    typeof value === 'string' &&
    parseSavedThemeId(value).ok
    ? value
    : undefined;
}

function savedThemesNamedHere(
  thisComputer: SettingsReading<AccountSettingsList>['settings'],
  except: readonly string[] = [],
): Set<string> {
  return new Set(
    COLOUR_THEME_SETTINGS.flatMap((name) => {
      const setting = thisComputer[name];
      const savedTheme =
        setting?.source === 'chosen' ? savedThemeInSetting(name, setting.value) : undefined;
      return savedTheme === undefined || except.includes(name) ? [] : [savedTheme];
    }),
  );
}

export function settingsToSendUp(
  account: SettingsReading<AccountSettingsList>,
  thisComputer: SettingsReading<AccountSettingsList>['settings'],
  accountThemeIds: ReadonlyMap<string, string> = new Map(),
): Record<string, unknown> {
  const toSet: Record<string, unknown> = {};
  for (const entry of ACCOUNT_SETTINGS) {
    const there = account.settings[entry.name];
    const here = thisComputer[entry.name];
    if (there === undefined || here === undefined) continue;
    if (
      there.source !== 'default' ||
      !can(there.capabilities, 'change') ||
      here.source !== 'chosen'
    )
      continue;
    if (!can(here.capabilities, 'change')) continue;
    const savedTheme = savedThemeInSetting(entry.name, here.value);
    if (savedTheme === undefined) toSet[entry.name] = here.value;
    else {
      const accountTheme = accountThemeIds.get(savedTheme);
      if (accountTheme !== undefined) toSet[entry.name] = accountTheme;
    }
  }
  return toSet;
}

function settingsToRemoveFromThisComputer(
  account: SettingsReading<AccountSettingsList>,
  thisComputer: SettingsReading<AccountSettingsList>['settings'],
  accountThemeIds: ReadonlyMap<string, string> = new Map(),
): AccountSettingName[] {
  return ACCOUNT_SETTINGS.filter((entry) => {
    const here = thisComputer[entry.name];
    if (account.settings[entry.name] === undefined || here?.source !== 'chosen') return false;
    if (!can(here.capabilities, 'change')) return false;
    const savedTheme = savedThemeInSetting(entry.name, here.value);
    return savedTheme === undefined || accountThemeIds.has(savedTheme);
  }).map((entry) => entry.name);
}

export function createMySettingsResolver(options: MySettingsResolverOptions): MySettingsResolver {
  const { cloud, thisComputers, paths, changed, event } = options;
  const armDeadline = options.armDeadline ?? armByTimer;
  const setTimer =
    options.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms).unref());
  const clearTimer =
    options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const copyPath = accountSettingsCopyPath(paths);
  const callsInFlight = new Set<() => void>();
  let stopped = false;
  let state: AccountState | undefined;
  let jobs: Promise<unknown> = Promise.resolve();
  let copyWork: Promise<unknown> = Promise.resolve();
  let lastView: string | undefined;
  let streamsOpen = 0;
  let timer: unknown;
  let timerGeneration = 0;

  const arm = (deadline: MySettingsDeadline): ArmedDeadline => {
    const { promise, resolve } = Promise.withResolvers<'expired'>();
    return { expired: promise, disarm: armDeadline(deadline, () => resolve('expired')) };
  };

  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = jobs.then(job);
    jobs = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const underCopyLock = <T>(work: () => Promise<T>): Promise<T> => {
    const run = copyWork.then(work);
    copyWork = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const who = async (): Promise<Who> => {
    const account = await cloud.account().catch((error: unknown) => {
      event(
        { event: 'local-endpoint.account-read-failed', failure: failureCode(error) },
        'the background process could not read who is signed in',
      );
      return 'cloud_unreachable' as const;
    });
    if (account === 'cloud_unreachable') return { kind: 'unreadable' };
    if (account.kind === 'signed_out') return { kind: 'nobody' };
    return { kind: 'account', accountId: account.accountId };
  };

  const stateFor = (accountId: string): AccountState => {
    if (state?.accountId !== accountId)
      state = { accountId, attempt: 'none', inDoubt: false, pass: undefined, refresh: undefined };
    return state;
  };

  const usableCopy = (copy: AccountSettingsCopyRead, current: Who): UsableCopy | undefined =>
    copy.kind === 'copy' &&
    (current.kind === 'unreadable' ||
      (current.kind === 'account' && copy.accountId === current.accountId))
      ? copy
      : undefined;

  const sameAccountUnusableCopy = (
    copy: AccountSettingsCopyRead,
    accountId: string,
  ): copy is UnusableAccountCopy => copy.kind === 'unusable' && copy.accountId === accountId;

  const sameAccountCopy = (copy: AccountSettingsCopyRead, accountId: string): boolean =>
    (copy.kind === 'copy' || copy.kind === 'unusable') && copy.accountId === accountId;

  const copyOf = async (accountId: string): Promise<UsableCopy | undefined> =>
    usableCopy(await readAccountSettingsCopy(paths), { kind: 'account', accountId });

  const markShowing = (current: Who): boolean =>
    current.kind === 'unreadable' ||
    cloud.simulatedOffline ||
    (current.kind === 'account' &&
      state?.accountId === current.accountId &&
      state.attempt === 'failed');

  const announceInLock = async (): Promise<void> => {
    const current = await who();
    let view = 'this-computer';
    if (current.kind !== 'nobody') {
      const copy = usableCopy(await readAccountSettingsCopy(paths), current);
      view = copy === undefined ? 'no-copy' : JSON.stringify([copy.reading, markShowing(current)]);
    }
    if (lastView !== undefined && view !== lastView) changed();
    lastView = view;
  };

  const notCopied = (error: unknown) =>
    event(
      { event: 'local-endpoint.account-settings-uncopied', failure: failureCode(error) },
      'the background process could not write or remove its copy of the account’s settings',
    );

  const forgetCopyUnlessCurrent = (): Promise<void> =>
    underCopyLock(async () => {
      const current = await who();
      const copy = await readAccountSettingsCopy(paths);
      const keep =
        current.kind === 'unreadable' ||
        copy.kind === 'absent' ||
        (current.kind === 'account' &&
          (copy.kind === 'copy'
            ? copy.accountId === current.accountId
            : copy.accountId === undefined || copy.accountId === current.accountId));
      if (!keep) await rm(copyPath, { force: true }).catch(notCopied);
      await announceInLock();
    });

  const writeCopy = (accountId: string, answer: unknown): Promise<boolean> =>
    underCopyLock(async () => {
      const current = await who();
      if (current.kind !== 'account' || current.accountId !== accountId) return false;
      const held = stateFor(accountId);
      const copy: AccountSettingsCopy = {
        accountId,
        readAt: new Date(now()).toISOString(),
        answer,
      };
      try {
        await mkdir(dirname(copyPath), { recursive: true, mode: 0o700 });
        await atomicWriteFile(copyPath, `${JSON.stringify(copy)}\n`, { mode: 0o600 });
        held.attempt = 'reached';
      } catch (error) {
        notCopied(error);
        held.attempt = 'failed';
      }
      await announceInLock();
      return held.attempt === 'reached';
    });

  const unread = (reason: string) =>
    event(
      { event: 'local-endpoint.account-settings-unread', reason },
      'the background process could not read or change the account’s settings',
    );

  const copyUnusable = (copy: UnusableAccountCopy) =>
    event(
      { event: 'local-endpoint.account-settings-copy-unusable', fields: copy.fields.join(' ') },
      'the background process’s copy of the account’s settings did not have the shape this build reads',
    );

  const accountAnswerOf = (outcome: CloudOutcome) => {
    const answer = settingsAnswerOf(outcome);
    if (answer === undefined && outcome.kind === 'answered' && isSuccess(outcome.status))
      event(
        {
          event: 'local-endpoint.account-settings-unusable',
          fields: accountSettingsAnswerIssues(successBodyOf(outcome)).join(' '),
        },
        'the account’s settings answer did not have the shape this build reads',
      );
    return answer;
  };

  const refused = (status: number) =>
    event(
      { event: 'local-endpoint.account-settings-refused', reason: `status-${status}` },
      'the account refused the change this computer sent up at a sign-in',
    );

  const themeRefused = (status: number) =>
    event(
      { event: 'local-endpoint.account-theme-refused', reason: `status-${status}` },
      'the account refused a theme this computer sent up at a sign-in',
    );

  const unconfirmed = (reason: string) =>
    event(
      { event: 'local-endpoint.account-settings-unconfirmed', reason },
      'the background process could not confirm a change to the account’s settings',
    );

  const unsentOrUnconfirmed = (outcome: UnusedOutcome) => {
    if (
      outcome.kind === 'state' &&
      (outcome.state === 'cloud_unreachable' || outcome.state === 'signed_out')
    )
      unread(outcome.state);
    else unconfirmed(unreadReason(outcome));
  };

  const signInEnded = () =>
    event(
      { event: 'local-endpoint.account-sign-in-ended' },
      'the sign-in a call for the account’s settings was made for has ended',
    );

  const recordUnreached = (held: AccountState, reason: string): Promise<void> =>
    underCopyLock(async () => {
      unread(reason);
      held.attempt = 'failed';
      await announceInLock();
    });

  const callCloud = (accountId: string, request: CloudRequest): Promise<CloudOutcome> => {
    if (stopped) return Promise.resolve(UNREACHABLE);
    const { promise, resolve } = Promise.withResolvers<CloudOutcome>();
    const closing = new AbortController();
    const end = () => closing.abort();
    let settled = false;
    let refusal: typeof ANOTHER_ACCOUNT | undefined;
    const disarm = armDeadline('cloud-call', end);
    callsInFlight.add(end);
    const settle = (outcome: CloudOutcome) => {
      if (settled) return;
      settled = true;
      disarm();
      callsInFlight.delete(end);
      if (outcome.kind === 'another-account') signInEnded();
      resolve(outcome);
    };
    const page: EndpointPage = {
      gone: new AbortController().signal,
      closing: closing.signal,
      state: (answered) => settle(refusal ?? { kind: 'state', state: answered }),
      begin: (status, headers) => {
        if (namesAnotherAccount(status, headers)) refusal = ANOTHER_ACCOUNT;
        const chunks: Buffer[] = [];
        const sink = new Writable({
          write(chunk: Buffer, _encoding, done) {
            chunks.push(chunk);
            done();
          },
          final(done) {
            settle(refusal ?? { kind: 'answered', status, headers, body: Buffer.concat(chunks) });
            done();
          },
        });
        sink.once('close', () => settle(refusal ?? { kind: 'unfinished' }));
        return sink;
      },
    };
    const address = new URL(cloud.origin);
    address.pathname = request.path;
    address.search = new URLSearchParams(request.query).toString();
    const bytes =
      request.body === undefined ? undefined : Buffer.from(JSON.stringify(request.body));
    const named = {
      accept: 'application/json',
      [CONNECTION_TYPE_HEADER]: 'desktop',
      [CLOUD_REQUEST_HEADER.expectedPrincipalId]: accountId,
    };
    cloud.forward({
      method: request.method,
      address,
      headers: bytes === undefined ? named : { ...named, 'content-type': 'application/json' },
      body: Readable.from(bytes === undefined ? [] : [bytes]),
      resendable: true,
      page,
    });
    return promise;
  };

  const runRefresh = async (held: AccountState): Promise<boolean> => {
    try {
      if (stopped || cloud.simulatedOffline) return false;
      const existing = await readAccountSettingsCopy(paths);
      if (!sameAccountCopy(existing, held.accountId)) return false;
      if (sameAccountUnusableCopy(existing, held.accountId)) copyUnusable(existing);
      const outcome = await callCloud(held.accountId, READ_SETTINGS);
      const answer = accountAnswerOf(outcome);
      if (answer !== undefined) return await writeCopy(held.accountId, answer.raw);
      if (
        outcome.kind !== 'another-account' &&
        (outcome.kind !== 'state' || outcome.state !== 'signed_out')
      )
        await recordUnreached(held, unreadReason(outcome));
      return false;
    } finally {
      held.inDoubt = false;
    }
  };

  const refreshFor = (held: AccountState): Promise<boolean> => {
    held.refresh ??= enqueue(() => runRefresh(held)).finally(() => {
      held.refresh = undefined;
    });
    return held.refresh;
  };

  const stillCurrent = async (accountId: string): Promise<boolean> => {
    const current = await who();
    return current.kind === 'account' && current.accountId === accountId;
  };

  const notRemoved = (failure: string) =>
    event(
      { event: 'local-endpoint.this-computers-settings-unremoved', failure },
      'the background process could not remove from this computer the settings the account answers for',
    );

  const notThemeRemoved = (failure: string) =>
    event(
      { event: 'local-endpoint.this-computers-themes-unremoved', failure },
      'the background process could not remove from this computer the themes the account answers for',
    );

  const notSettingsRead = () =>
    event(
      { event: 'local-endpoint.this-computers-settings-unread' },
      'the background process could not read this computer’s settings file',
    );

  const notThemesRead = (failure: string, someRead: boolean) =>
    event(
      { event: 'local-endpoint.this-computers-themes-unread', failure, someRead },
      'the background process could not read this computer’s themes',
    );

  const removeFromThisComputer = async (
    names: readonly AccountSettingName[],
  ): Promise<readonly AccountSettingName[]> => {
    if (names.length === 0) return names;
    try {
      const outcome = await thisComputers.change({ reset: [...names] });
      if (outcome.kind === 'settings') return names;
      notRemoved(outcome.kind);
    } catch (error) {
      notRemoved(failureCode(error));
    }
    return [];
  };

  const removeThemesFromThisComputer = async (
    themes: readonly LocalSettingsThemeResource[],
  ): Promise<void> => {
    for (const theme of themes) {
      try {
        const outcome = await thisComputers.writeTheme({
          kind: 'delete',
          input: { themeId: theme.id, ifMatch: theme.etag },
        });
        if (outcome.kind === 'refused') notThemeRemoved(outcome.refusal.code);
      } catch (error) {
        notThemeRemoved(failureCode(error));
      }
    }
  };

  const sameScheme = (
    left: LocalSettingsThemeResource,
    right: LocalSettingsThemeResource,
  ): boolean => {
    const normalized = (theme: LocalSettingsThemeResource) =>
      JSON.stringify({ ...theme.scheme, name: theme.scheme.name.trim() });
    return normalized(left) === normalized(right);
  };

  const everyThemeOnThisComputer = async (): Promise<LocalSettingsThemeRecord[]> => {
    const themes: LocalSettingsThemeRecord[] = [];
    let cursor: string | undefined;
    do {
      const listed = await thisComputers.listThemes({ cursor, limit: PAGE_LIMIT_MAX });
      if (listed.kind === 'refused') {
        notThemesRead(listed.refusal.code, themes.length > 0);
        return themes;
      }
      themes.push(...listed.list.items);
      cursor = listed.list.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return themes;
  };

  const everyThemeOfTheAccount = async (
    accountId: string,
    answerBy?: ArmedDeadline,
  ): Promise<Pick<LocalSettingsThemeList, 'items' | 'unusable'> | undefined> => {
    const themes: Pick<LocalSettingsThemeList, 'items' | 'unusable'> = { items: [], unusable: [] };
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const call = callCloud(accountId, listThemesRequest({ cursor, limit: PAGE_LIMIT_MAX }));
      const listed = await (answerBy === undefined ? call : Promise.race([call, answerBy.expired]));
      if (listed === 'expired') {
        unread('unfinished');
        return undefined;
      }
      const page = themeListOf(listed);
      if (page === undefined) {
        if (listed.kind !== 'another-account') unread(unreadReason(listed));
        return undefined;
      }
      themes.items.push(...page.items);
      themes.unusable.push(...page.unusable);
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined && seen.has(cursor)) {
        unread('repeated-cursor');
        return undefined;
      }
      if (cursor !== undefined) seen.add(cursor);
    } while (cursor !== undefined);
    return themes;
  };

  const runPass = async (held: AccountState): Promise<boolean> => {
    if (stopped || cloud.simulatedOffline) return false;
    if ((await copyOf(held.accountId)) !== undefined) return true;
    const read = await callCloud(held.accountId, READ_SETTINGS);
    let account = accountAnswerOf(read);
    if (account === undefined) {
      if (read.kind !== 'another-account') unread(unreadReason(read));
      return false;
    }
    const thisComputersReading = await thisComputers.readForSignIn();
    if (thisComputersReading.unreadable !== undefined) notSettingsRead();
    const thisComputer = thisComputersReading.settings;
    let reading = account.reading;
    const accountThemeIds = new Map<string, string>();
    const confirmedLocalThemes: LocalSettingsThemeResource[] = [];
    const localThemes =
      thisComputersReading.unreadable === undefined ? await everyThemeOnThisComputer() : [];
    if (localThemes.length > 0) {
      const accountThemes = await everyThemeOfTheAccount(held.accountId);
      if (accountThemes === undefined) return false;
      const heldThemes = new Map(accountThemes.items.map((theme) => [theme.id, theme]));
      let room = Math.max(
        0,
        SETTINGS_THEMES_PER_ACCOUNT - accountThemes.items.length - accountThemes.unusable.length,
      );
      const chosenIds = savedThemesNamedHere(thisComputer);
      const ordered = localThemes.toSorted(
        (left, right) =>
          Number(chosenIds.has(right.id)) - Number(chosenIds.has(left.id)) ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );
      for (const theme of ordered) {
        const derived = deriveSavedThemeName(theme.scheme.name);
        if (!derived.ok) continue;
        const heldTheme = heldThemes.get(derived.id);
        if (heldTheme !== undefined) {
          if (sameScheme(theme, heldTheme)) {
            accountThemeIds.set(theme.id, heldTheme.id);
            confirmedLocalThemes.push(theme);
          }
          continue;
        }
        if (room === 0) continue;
        if (!(await stillCurrent(held.accountId))) return false;
        const created = await callCloud(
          held.accountId,
          cloudThemeRequest({
            kind: 'create',
            input: {
              schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
              name: derived.name,
              scheme: savedThemeSchemeToSave(theme.scheme),
            },
          }),
        );
        if (created.kind === 'another-account') return false;
        if (created.kind === 'answered' && created.status >= 400 && created.status <= 499) {
          themeRefused(created.status);
          continue;
        }
        if (created.kind !== 'answered' || !isSuccess(created.status)) {
          unsentOrUnconfirmed(created);
          return false;
        }
        const record = readSavedThemeRecord(successBodyOf(created));
        if (record === undefined) {
          unconfirmed(unreadReason(created));
          return false;
        }
        room -= 1;
        heldThemes.set(record.id, record);
        accountThemeIds.set(theme.id, record.id);
        confirmedLocalThemes.push(theme);
      }
      const afterThemes = await callCloud(held.accountId, READ_SETTINGS);
      account = accountAnswerOf(afterThemes);
      if (account === undefined) {
        if (afterThemes.kind !== 'another-account') unread(unreadReason(afterThemes));
        return false;
      }
      reading = account.reading;
    }

    const toSet = settingsToSendUp(reading, thisComputer, accountThemeIds);
    const toRemove = settingsToRemoveFromThisComputer(reading, thisComputer, accountThemeIds);
    const finish = async (
      answer: unknown,
      settingNames: readonly AccountSettingName[] = toRemove,
      readAgain = false,
    ): Promise<boolean> => {
      if (!(await stillCurrent(held.accountId))) return false;
      const removed = await removeFromThisComputer(settingNames);
      const stillNamedHere = savedThemesNamedHere(thisComputer, removed);
      await removeThemesFromThisComputer(
        confirmedLocalThemes.filter((theme) => !stillNamedHere.has(theme.id)),
      );
      if (!readAgain) return writeCopy(held.accountId, answer);
      const latest = await callCloud(held.accountId, READ_SETTINGS);
      const latestAnswer = accountAnswerOf(latest);
      if (latestAnswer !== undefined) return writeCopy(held.accountId, latestAnswer.raw);
      if (latest.kind !== 'another-account') unread(unreadReason(latest));
      return false;
    };
    if (Object.keys(toSet).length === 0) return finish(account.raw);
    if (!(await stillCurrent(held.accountId))) return false;
    const sent = await callCloud(held.accountId, changeSettings({ set: toSet }));
    const answer = accountAnswerOf(sent);
    if (answer !== undefined) return finish(answer.raw, toRemove, confirmedLocalThemes.length > 0);
    if (sent.kind === 'another-account') return false;
    if (sent.kind === 'answered' && sent.status >= 400 && sent.status <= 499) {
      refused(sent.status);
      return finish(
        account.raw,
        toRemove.filter((name) => !Object.hasOwn(toSet, name)),
      );
    }
    unsentOrUnconfirmed(sent);
    return false;
  };

  const passFor = (held: AccountState): Promise<boolean> => {
    held.pass ??= enqueue(() => runPass(held)).finally(() => {
      held.pass = undefined;
    });
    return held.pass;
  };

  const answerNow = async (markRegardless: boolean): Promise<MySettingsRead> => {
    const current = await who();
    if (current.kind === 'nobody') {
      await forgetCopyUnlessCurrent();
      return thisComputers.read();
    }
    const copy = usableCopy(await readAccountSettingsCopy(paths), current);
    if (copy === undefined) return UNREACHABLE;
    const marked = markRegardless || markShowing(current);
    return {
      kind: 'settings',
      settings: copyAnswer(copy.reading, marked ? { readAt: copy.readAt } : undefined),
    };
  };

  const read = async (): Promise<MySettingsRead> => {
    const answerBy = arm('answer');
    try {
      const current = await who();
      if (current.kind === 'nobody') {
        await forgetCopyUnlessCurrent();
        return await thisComputers.read();
      }
      const held = current.kind === 'account' ? stateFor(current.accountId) : undefined;
      const refresh = held?.inDoubt ? refreshFor(held) : undefined;
      const found = await readAccountSettingsCopy(paths);
      const copy = usableCopy(found, current);
      if (held === undefined)
        return copy === undefined
          ? UNREACHABLE
          : { kind: 'settings', settings: copyAnswer(copy.reading, { readAt: copy.readAt }) };
      if (copy === undefined) {
        if (
          found.kind === 'copy' ||
          (found.kind === 'unusable' &&
            found.accountId !== undefined &&
            found.accountId !== held.accountId)
        )
          await Promise.race([forgetCopyUnlessCurrent(), answerBy.expired]);
        if (stopped || cloud.simulatedOffline) return UNREACHABLE;
        const sync = sameAccountUnusableCopy(found, held.accountId)
          ? refreshFor(held)
          : passFor(held);
        await Promise.race([sync, answerBy.expired]);
        return await answerNow(false);
      }
      if (refresh !== undefined) {
        const refreshed = await Promise.race([refresh, answerBy.expired]);
        return await answerNow(refreshed === 'expired');
      }
      if (
        !stopped &&
        !cloud.simulatedOffline &&
        (held.attempt === 'failed' || now() - Date.parse(copy.readAt) >= ACCOUNT_SETTINGS_POLL_MS)
      )
        void refreshFor(held);
      return {
        kind: 'settings',
        settings: copyAnswer(
          copy.reading,
          markShowing(current) ? { readAt: copy.readAt } : undefined,
        ),
      };
    } finally {
      answerBy.disarm();
    }
  };

  const unansweredWrite = async (
    held: AccountState,
    outcome: Exclude<CloudOutcome, { readonly kind: 'answered' }>,
  ): Promise<typeof UNREACHABLE | typeof OUTCOME_UNKNOWN | typeof SIGNED_OUT> => {
    switch (outcome.kind) {
      case 'unfinished':
        held.inDoubt = true;
        return OUTCOME_UNKNOWN;
      case 'state':
        if (outcome.state === 'outcome_unknown') {
          held.inDoubt = true;
          return OUTCOME_UNKNOWN;
        }
        if (outcome.state === 'cloud_unreachable') {
          await recordUnreached(held, outcome.state);
          return UNREACHABLE;
        }
        return SIGNED_OUT;
      case 'another-account': {
        const current = await who();
        return current.kind === 'unreadable' ? UNREACHABLE : SIGNED_OUT;
      }
    }
  };

  const refusedWrite = (
    held: AccountState,
    outcome: Extract<CloudOutcome, { readonly kind: 'answered' }>,
  ): CloudAnswer => {
    if (outcome.status >= 500) held.inDoubt = true;
    return {
      kind: 'cloud-answer',
      status: outcome.status,
      headers: outcome.headers,
      body: outcome.body,
    };
  };

  const changeOutcome = async (
    held: AccountState,
    outcome: CloudOutcome,
  ): Promise<MySettingsChanged> => {
    if (outcome.kind !== 'answered') return unansweredWrite(held, outcome);
    if (!isSuccess(outcome.status)) return refusedWrite(held, outcome);
    const answer = accountAnswerOf(outcome);
    if (answer === undefined) {
      unconfirmed(unreadReason(outcome));
      held.inDoubt = true;
      void refreshFor(held);
      return OUTCOME_UNKNOWN;
    }
    await writeCopy(held.accountId, answer.raw);
    return {
      kind: 'settings',
      settings: UpdatedLocalMySettingsSchema.parse(accountAnswer(answer.reading)),
    };
  };

  const themeWriteOutcome = async (
    held: AccountState,
    write: MyThemeWrite,
    outcome: CloudOutcome,
  ): Promise<MyThemeWritten> => {
    if (outcome.kind !== 'answered') return unansweredWrite(held, outcome);
    if (!isSuccess(outcome.status)) return refusedWrite(held, outcome);
    held.inDoubt = true;
    void refreshFor(held);
    changed();
    const written = themeWrittenOf(write, outcome);
    if (written !== undefined) return written;
    unconfirmed(unreadReason(outcome));
    return OUTCOME_UNKNOWN;
  };

  const unsentChange = (accountId: string, current: Who): UnsentState =>
    current.kind === 'unreadable' || (current.kind === 'account' && current.accountId === accountId)
      ? UNREACHABLE
      : SIGNED_OUT;

  const sendInTurn = <T>(
    held: AccountState,
    sendBy: ArmedDeadline,
    unsent: (current: Who) => T | Promise<T>,
    send: () => Promise<T>,
  ): Promise<T | typeof UNREACHABLE> => {
    let phase: 'waiting' | 'answering' | 'abandoned' = 'waiting';
    const { promise, resolve, reject } = Promise.withResolvers<T | typeof UNREACHABLE>();
    void sendBy.expired.then(() => {
      if (phase !== 'waiting') return;
      phase = 'abandoned';
      resolve(UNREACHABLE);
    });
    void enqueue(async (): Promise<T | typeof UNREACHABLE> => {
      const current = await who();
      const copy = await copyOf(held.accountId);
      if (phase !== 'waiting') return UNREACHABLE;
      phase = 'answering';
      sendBy.disarm();
      if (current.kind !== 'account' || current.accountId !== held.accountId)
        return unsent(current);
      if (copy === undefined) return unsent(current);
      return send();
    }).then(resolve, reject);
    return promise;
  };

  const ready = async (
    held: AccountState,
    sendBy: ArmedDeadline,
  ): Promise<{ readonly passed: true } | { readonly passed: false; readonly current: Who }> => {
    const found = await Promise.race([
      underCopyLock(() => readAccountSettingsCopy(paths)),
      sendBy.expired,
    ]);
    if (found === 'expired') return { passed: false, current: await who() };
    if (usableCopy(found, { kind: 'account', accountId: held.accountId }) !== undefined)
      return { passed: true };
    const sync = sameAccountUnusableCopy(found, held.accountId) ? refreshFor(held) : passFor(held);
    const passed = await Promise.race([sync, sendBy.expired]);
    return passed === true ? { passed: true } : { passed: false, current: await who() };
  };

  const change = async (requested: MySettingsChange): Promise<MySettingsChanged> => {
    const sendBy = arm('send-by');
    try {
      const current = await who();
      if (current.kind === 'nobody') return await thisComputers.change(requested);
      if (current.kind === 'unreadable' || stopped || cloud.simulatedOffline) return UNREACHABLE;
      const held = stateFor(current.accountId);
      const first = await ready(held, sendBy);
      if (!first.passed) return unsentChange(held.accountId, first.current);
      return await sendInTurn(
        held,
        sendBy,
        (now) => unsentChange(held.accountId, now),
        async () => changeOutcome(held, await callCloud(held.accountId, changeSettings(requested))),
      );
    } finally {
      sendBy.disarm();
    }
  };

  const readThemes = async <T>(
    onThisComputer: () => Promise<T>,
    request: CloudRequest,
    fromTheAccount: (outcome: CloudOutcome) => T | undefined,
    completed: (answer: T, accountId: string) => Promise<T | typeof UNREACHABLE> = async (answer) =>
      answer,
  ): Promise<T | typeof UNREACHABLE> => {
    const unsent = async (current: Who): Promise<T | typeof UNREACHABLE> =>
      current.kind === 'nobody' ? onThisComputer() : UNREACHABLE;
    const outcomeOf = async (
      outcome: CloudOutcome,
      accountId: string,
    ): Promise<T | typeof UNREACHABLE> => {
      const answer = fromTheAccount(outcome);
      if (answer !== undefined) return completed(answer, accountId);
      if (
        outcome.kind === 'another-account' ||
        (outcome.kind === 'state' && outcome.state === 'signed_out')
      )
        return unsent(await who());
      unread(unreadReason(outcome));
      return UNREACHABLE;
    };
    const sendBy = arm('send-by');
    try {
      const current = await who();
      if (current.kind === 'nobody') return await onThisComputer();
      if (current.kind === 'unreadable' || stopped || cloud.simulatedOffline) return UNREACHABLE;
      const held = stateFor(current.accountId);
      const first = await ready(held, sendBy);
      if (!first.passed) return await unsent(first.current);
      return await sendInTurn(held, sendBy, unsent, async () =>
        outcomeOf(await callCloud(held.accountId, request), held.accountId),
      );
    } finally {
      sendBy.disarm();
    }
  };

  const listThemes = async (page: MyThemesPage): Promise<MyThemesListed> => {
    if (page.includeTotalCount !== true)
      return readThemes<MyThemesListed>(
        () => thisComputers.listThemes(page),
        listThemesRequest(page),
        themeListed,
      );
    const answerBy = arm('answer');
    try {
      return await readThemes<MyThemesListed>(
        () => thisComputers.listThemes(page),
        listThemesRequest(page),
        themeListed,
        async (listed, accountId) => {
          if (listed.kind !== 'list') return listed;
          const everyTheme = await everyThemeOfTheAccount(accountId, answerBy);
          return everyTheme === undefined
            ? UNREACHABLE
            : { kind: 'list', list: { ...listed.list, totalCount: everyTheme.items.length } };
        },
      );
    } finally {
      answerBy.disarm();
    }
  };

  const readTheme = (themeId: string): Promise<MyThemeRead> =>
    readThemes<MyThemeRead>(
      () => thisComputers.readTheme(themeId),
      themeRequest(themeId),
      (outcome) => themeReadOf(themeId, outcome),
    );

  const writeTheme = async (write: MyThemeWrite): Promise<MyThemeWritten> => {
    const sendBy = arm('send-by');
    try {
      const current = await who();
      if (current.kind === 'nobody') return await thisComputers.writeTheme(write);
      if (current.kind === 'unreadable' || stopped || cloud.simulatedOffline) return UNREACHABLE;
      const held = stateFor(current.accountId);
      const first = await ready(held, sendBy);
      if (!first.passed) return unsentChange(held.accountId, first.current);
      return await sendInTurn(
        held,
        sendBy,
        (now) => unsentChange(held.accountId, now),
        async () =>
          themeWriteOutcome(held, write, await callCloud(held.accountId, cloudThemeRequest(write))),
      );
    } finally {
      sendBy.disarm();
    }
  };

  const check = async ({ firstRead }: { readonly firstRead: boolean }): Promise<void> => {
    if (stopped || cloud.simulatedOffline) return;
    const current = await who();
    if (current.kind !== 'account') return;
    const held = stateFor(current.accountId);
    const existing = await readAccountSettingsCopy(paths);
    if (sameAccountCopy(existing, current.accountId)) await refreshFor(held);
    else if (firstRead) await passFor(held);
  };

  const cancelTimer = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  const rearm = async (): Promise<void> => {
    timerGeneration += 1;
    const generation = timerGeneration;
    const current = streamsOpen > 0 && !stopped ? await who() : undefined;
    if (generation !== timerGeneration) return;
    if (stopped || current?.kind !== 'account') {
      cancelTimer();
      return;
    }
    if (timer !== undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      void check({ firstRead: true }).then(rearm);
    }, accountSettingsPollDelayMs(random));
  };

  const stopAccountChanges = cloud.onAccountChange(() => {
    void forgetCopyUnlessCurrent();
    void rearm();
  });

  const stopOfflineChanges = cloud.onSimulatedOfflineChange((enabled) => {
    void underCopyLock(announceInLock);
    if (!enabled) void check({ firstRead: false });
  });

  void forgetCopyUnlessCurrent();

  return {
    read,
    change,
    listThemes,
    readTheme,
    writeTheme,
    eventStreams: (open) => {
      streamsOpen = open;
      void rearm();
    },
    close: async () => {
      stopped = true;
      timerGeneration += 1;
      cancelTimer();
      stopAccountChanges();
      stopOfflineChanges();
      for (const end of callsInFlight) end();
      await jobs;
      await copyWork;
      thisComputers.close();
    },
  };
}
