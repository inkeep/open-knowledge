import {
  type CloudUnreachable,
  CloudUnreachableSchema,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalSettingsThemeDeletedReader,
  type LocalSettingsThemeList,
  LocalSettingsThemeListReader,
  localEndpointContract,
} from '@inkeep/openknowledge-core/local-api';
import type { CloudAccountRef } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  createPublicApiClient,
  isPrincipalMismatchRefusal,
  type PublicApiInputs,
} from '@inkeep/openknowledge-core/public-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  type SettingsChange,
  type SettingsReading,
} from '@inkeep/openknowledge-core/settings';
import {
  type LocalSettingsThemeResource,
  SavedThemeRecordReader,
} from '@inkeep/openknowledge-core/user-settings-api';
import { publishAccountSettings } from '@/lib/account-settings-publications';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { type PageRequest, walkEveryPage } from '../page-walk';
import { decodeAccountSettingsResponse, decodeSettingsResponse } from '../settings-reads';
import type { Clients, CloudFetch } from './clients';

export class ThemeListIncomplete extends Error {
  override name = 'ThemeListIncomplete';
  readonly read: Pick<LocalSettingsThemeList, 'items' | 'unusable'>;
  constructor(
    read: Pick<LocalSettingsThemeList, 'items' | 'unusable'>,
    options: { readonly cause: unknown },
  ) {
    super('A later page of your custom themes could not be read.', options);
    this.read = read;
  }
}

async function readEveryThemePage(
  readPage: (request: PageRequest) => Promise<LocalSettingsThemeList>,
  signal: AbortSignal | undefined,
): Promise<LocalSettingsThemeList> {
  const walk = await walkEveryPage(readPage, signal);
  const read = {
    items: walk.pages.flatMap((page) => page.items),
    unusable: walk.pages.flatMap((page) => page.unusable),
  };
  if (!walk.complete) throw new ThemeListIncomplete(read, { cause: walk.cause });
  return { ...read, nextCursor: null };
}

export interface PersonalSettingsReading extends SettingsReading<AccountSettingsList> {
  readonly cloudUnreachable?: CloudUnreachable;
  readonly savedThemesInUse?: readonly LocalSettingsThemeResource[];
}

export interface PersonalSettingsPlace {
  readonly person: CloudAccountRef | 'device';
  readonly client: PersonalSettingsClient;
}

export interface PersonalSettingsClient {
  readonly host: 'desktop' | 'web';
  read(signal?: AbortSignal): Promise<PersonalSettingsReading>;
  change(
    change: SettingsChange<AccountSettingsList>,
    closingPage: boolean,
  ): Promise<PersonalSettingsReading>;
  listThemes(signal?: AbortSignal): Promise<LocalSettingsThemeList>;
  createTheme(
    input: PublicApiInputs['me']['settings']['themes']['create'],
  ): Promise<LocalSettingsThemeResource>;
  updateTheme(
    input: PublicApiInputs['me']['settings']['themes']['replace'],
  ): Promise<LocalSettingsThemeResource>;
  deleteTheme(input: PublicApiInputs['me']['settings']['themes']['delete']): Promise<void>;
}

export class PersonalSettingsSignedOut extends Error {
  override name = 'PersonalSettingsSignedOut';
  readonly rereadSession: boolean;

  constructor({ rereadSession = true } = {}) {
    super('The account for this settings change is no longer signed in.');
    this.rereadSession = rereadSession;
  }
}

const READ = 'me.settings.get';
const CHANGE = 'me.settings.update';

function decode(
  host: 'web' | 'desktop',
  procedure: string,
  answer: unknown,
): PersonalSettingsReading {
  const reading =
    host === 'web'
      ? decodeAccountSettingsResponse(answer, procedure)
      : decodeSettingsResponse(ACCOUNT_SETTINGS, answer, procedure);
  const mark = CloudUnreachableSchema.safeParse(
    host === 'desktop' &&
      typeof answer === 'object' &&
      answer !== null &&
      'cloudUnreachable' in answer
      ? answer.cloudUnreachable
      : undefined,
  );
  const receivedThemes =
    typeof answer === 'object' && answer !== null && 'savedThemesInUse' in answer
      ? answer.savedThemesInUse
      : undefined;
  const savedThemesInUse = Array.isArray(receivedThemes)
    ? receivedThemes.flatMap((record: unknown) => {
        const parsed = SavedThemeRecordReader.safeParse(record);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  return {
    ...reading,
    savedThemesInUse,
    ...(mark.success ? { cloudUnreachable: mark.data } : {}),
  };
}

function notChangeable<M extends Readonly<Record<string, { readonly canChange: boolean }>>>(
  entries: M,
): M {
  const result: Record<string, { readonly canChange: boolean }> = {};
  for (const [name, entry] of Object.entries(entries))
    result[name] = { ...entry, canChange: false };
  return result as M;
}

function recognizingSignOut(send: CloudFetch): CloudFetch {
  return async (url, init) => {
    const response = await send(url, init);
    if (
      response.status === 401 &&
      response.headers.get(LOCAL_ENDPOINT_STATE_HEADER) === 'signed_out'
    )
      throw new PersonalSettingsSignedOut();
    return response;
  };
}

function recognizeCloudSignOut<Result>(answer: Promise<Result>): Promise<Result> {
  return answer.catch((error: unknown) => {
    if (isPrincipalMismatchRefusal(error))
      throw new PersonalSettingsSignedOut({ rereadSession: false });
    throw error;
  });
}

async function announcingThemeWrite<Result>(write: Promise<Result>): Promise<Result> {
  const answer = await recognizeCloudSignOut(write);
  publishAccountSettings();
  return answer;
}

export function createDesktopPersonalSettingsClient(
  send: CloudFetch,
  closingPageSend: CloudFetch,
): PersonalSettingsClient {
  const connect = (fetch: CloudFetch) =>
    createContractClient(
      { me: { settings: localEndpointContract.me.settings } },
      {
        connection: { connectionType: APP_CONNECTION_TYPE },
        origin: `https://${LOCAL_ENDPOINT_HOST}`,
        validation: 'except-outputs',
        fetch: recognizingSignOut(fetch),
      },
    ).me.settings;
  const api = connect(send);
  const closingPage = connect(closingPageSend);
  return {
    host: 'desktop',
    read: async (signal) => decode('desktop', READ, await api.get(undefined, { signal })),
    change: async (change, closing) =>
      decode('desktop', CHANGE, await (closing ? closingPage : api).update(change)),
    listThemes: (signal) =>
      readEveryThemePage(
        async (input) =>
          LocalSettingsThemeListReader.parse(await api.themes.list(input, { signal })),
        signal,
      ),
    createTheme: async (input) => SavedThemeRecordReader.parse(await api.themes.create(input)),
    updateTheme: async (input) => SavedThemeRecordReader.parse(await api.themes.replace(input)),
    deleteTheme: async (input) => {
      const deleted = await api.themes.delete(input);
      if (deleted.kind !== 'unknown') LocalSettingsThemeDeletedReader.parse(deleted);
    },
  };
}

export function personalSettingsClient(
  connections: Clients,
  account: CloudAccountRef | null,
  observeAccountAnswer: (response: Response) => void,
): PersonalSettingsClient | null {
  if (connections.kind === 'device') return connections.thisComputer.personalSettings;
  if (connections.thisComputer !== null) return connections.thisComputer.personalSettings;
  if (account === null) return null;
  const { transport } = connections.account(account);
  const send: CloudFetch = async (url, init) => {
    const response = await transport.fetch(url, { ...init, cache: 'no-store' });
    observeAccountAnswer(response);
    return response;
  };
  const api = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    ...transport,
    validation: 'except-outputs',
    fetch: send,
  });
  const closingPage = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    ...transport,
    validation: 'except-outputs',
    fetch: (url, init) => send(url, { ...init, keepalive: true }),
  });
  const themes = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    ...transport,
    validation: 'full',
    fetch: send,
  }).me.settings.themes;
  let held: { readonly reading: PersonalSettingsReading; readonly readAt: string } | undefined;
  let startedReads = 0;
  let rememberAfter = 0;
  const remember = (reading: PersonalSettingsReading) => {
    held = { reading, readAt: new Date().toISOString() };
  };
  return {
    host: 'web',
    read: async (signal) => {
      const number = ++startedReads;
      try {
        const reading = decode('web', READ, await api.me.settings.get(undefined, { signal }));
        if (number > rememberAfter) {
          remember(reading);
          rememberAfter = number;
        }
        return reading;
      } catch (error) {
        const failure = classifyPublicApiError(error);
        if (held === undefined || failure.source !== 'transport' || failure.kind === 'aborted')
          throw error;
        const { unrecognized } = held.reading;
        return {
          ...held.reading,
          settings: notChangeable(held.reading.settings),
          ...(unrecognized === undefined ? {} : { unrecognized: notChangeable(unrecognized) }),
          cloudUnreachable: { readAt: held.readAt },
        };
      }
    },
    change: async (change, closing) => {
      const before = held;
      const reading = decode(
        'web',
        CHANGE,
        await recognizeCloudSignOut((closing ? closingPage : api).me.settings.update(change)),
      );
      if (held === before) remember(reading);
      rememberAfter = startedReads;
      return reading;
    },
    listThemes: (signal) => readEveryThemePage((input) => themes.list(input, { signal }), signal),
    createTheme: (input) => announcingThemeWrite(themes.create(input)),
    updateTheme: (input) => announcingThemeWrite(themes.replace(input)),
    deleteTheme: async (input) => {
      await announcingThemeWrite(themes.delete(input));
    },
  };
}
