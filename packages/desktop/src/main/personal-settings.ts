import { isDeepStrictEqual } from 'node:util';
import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core';
import type { OkSpellingChange } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  can,
  classifyPublicApiError,
  PUBLIC_API_UNREADABLE_ANSWER,
  type PublicApiErrorKind,
  type PublicApiErrorSource,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { type BackgroundHostPaths, readSettingsAtStart } from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingName,
  DEVICE_SETTINGS,
  type DeviceSettingName,
  readLocalMySettingsAnswer,
  readSettingsAnswer,
  SETTINGS,
  type SettingsReading,
  type SettingValues,
  settingsAnswerIssues,
} from '@inkeep/openknowledge-core/settings';
import {
  BACKGROUND_RECONNECT_MS,
  type BackgroundHostClient,
} from './background/client/host-client.ts';
import { getLogger } from './desktop-logger.ts';
import type { MainEndpointSource } from './endpoint-client/account-read.ts';
import type { MainSettingsClient } from './endpoint-client/main-endpoint-client.ts';
import { sameComputer } from './link-destination-dialog.ts';

type NativeName = AccountSettingName | DeviceSettingName;
class UnreadableSettingsAnswer extends Error {
  readonly fields: readonly string[];

  constructor(message: string, fields: readonly string[]) {
    super(message);
    this.fields = fields;
  }
}

const defaults = Object.fromEntries(
  SETTINGS.map((entry) => [entry.name, entry.default]),
) as SettingValues<typeof SETTINGS>;

export interface SettingsConnection {
  readonly endpoint: MainEndpointSource;
  readonly client: MainSettingsClient;
  readonly changes: Pick<BackgroundHostClient, 'onPersonalSettingsChanged'>;
}

function followResource(load: (signal: AbortSignal) => Promise<void>, lifetime: AbortSignal) {
  let running: Promise<void> | undefined;
  let pending = false;
  function refresh(): Promise<void> {
    pending = true;
    running ??= (async () => {
      while (pending && !lifetime.aborted) {
        pending = false;
        await load(lifetime);
      }
    })().finally(() => {
      running = undefined;
      if (pending && !lifetime.aborted) return refresh();
    });
    return running;
  }
  return { refresh, settled: () => running };
}

export function createMainPersonalSettings(deps: {
  readonly paths: BackgroundHostPaths;
  readonly hasDeviceAuthority: boolean;
  readonly translate: (source: string) => string;
}) {
  let started = false;
  let account: SettingsReading<typeof ACCOUNT_SETTINGS> = { settings: {} };
  let device: SettingsReading<typeof DEVICE_SETTINGS> = { settings: {} };
  let connection: SettingsConnection | undefined;
  let accountLost = false;
  let deviceLost = false;
  let refused = false;
  let writing = false;
  let deviceGeneration = 0;
  let writeSignal: AbortSignal | undefined;
  const listeners = new Set<() => void>();
  let rereadDevice: (() => Promise<void>) | undefined;

  function read<N extends NativeName>(name: N) {
    const isDevice = DEVICE_SETTINGS.some((entry) => entry.name === name);
    const place = isDevice ? device : account;
    const entries = { ...account.settings, ...device.settings };
    const answeredEntry = place.unreadable ? undefined : entries[name];
    const contactLost = isDevice ? deviceLost : accountLost;
    const state =
      isDevice && !deps.hasDeviceAuthority
        ? 'no-authority'
        : place.unreadable
          ? 'unreadable'
          : !answeredEntry
            ? 'unanswered'
            : contactLost
              ? 'last-known'
              : 'answered';
    return {
      state,
      contactLost,
      canChange: Boolean(
        connection?.endpoint.current() &&
          state === 'answered' &&
          answeredEntry !== undefined &&
          can(answeredEntry.capabilities, 'change') &&
          (name !== 'spelling.checkWhileTyping' || (!writing && !refused)),
      ),
      unreadable: place.unreadable,
      answeredEntry,
      value: (answeredEntry?.value ?? defaults[name]) as SettingValues<typeof SETTINGS>[N],
    } as const;
  }

  function canChangeSpelling() {
    return read('spelling.checkWhileTyping').canChange;
  }

  function publish(update: () => void) {
    update();
    for (const listener of listeners) listener();
  }

  return {
    start(names: readonly NativeName[]) {
      if (started) return false;
      started = true;
      const startup = readSettingsAtStart(deps.paths, names);
      publish(() => {
        account = startup.account;
        if (deps.hasDeviceAuthority) device = startup.device;
      });
      return true;
    },
    read,
    canChangeSpelling,
    subscribe<N extends NativeName>(
      name: N,
      listener: (reading: ReturnType<typeof read<N>>, previous: ReturnType<typeof read<N>>) => void,
    ) {
      let previous = read(name);
      const changed = () => {
        const next = read(name);
        if (isDeepStrictEqual(next, previous)) return;
        const before = previous;
        previous = next;
        listener(next, before);
      };
      listeners.add(changed);
      return () => {
        listeners.delete(changed);
      };
    },
    async setSpelling(
      enabled = !read('spelling.checkWhileTyping').value,
    ): Promise<OkSpellingChange> {
      const problem = (
        status: 'unconfirmed' | 'refused',
        failure: {
          readonly sent: boolean;
          readonly kind: PublicApiErrorKind;
          readonly source?: PublicApiErrorSource;
          readonly status?: number;
          readonly fields?: readonly string[];
        },
      ): OkSpellingChange => {
        getLogger('personal-settings').warn(
          {
            setting: 'spelling.checkWhileTyping',
            outcome: status,
            sent: failure.sent,
            kind: failure.kind,
            source: failure.source,
            status: failure.status,
            fields: failure.fields,
          },
          'settings write failed',
        );
        return {
          status,
          message: deps.translate(
            status === 'refused'
              ? NATIVE_MENU_LABELS.spellingChangeRefused
              : NATIVE_MENU_LABELS.spellingChangeUnconfirmed,
          ),
        };
      };
      const peer = connection;
      if (!peer || !canChangeSpelling())
        return problem('refused', { sent: false, kind: 'unavailable' });
      const attempt = writeSignal;
      const before = device;
      publish(() => {
        writing = true;
      });
      try {
        const answer = await peer.client.device.settings.update(
          { set: { 'spelling.checkWhileTyping': enabled } },
          { signal: attempt },
        );
        const received = readSettingsAnswer(DEVICE_SETTINGS, answer);
        if (
          attempt !== writeSignal ||
          received === undefined ||
          received.unreadable ||
          !received.settings['spelling.checkWhileTyping']
        ) {
          if (attempt === writeSignal) {
            deviceGeneration += 1;
            publish(() => {
              deviceLost = true;
            });
            void rereadDevice?.();
          }
          return problem('unconfirmed', {
            sent: true,
            kind: attempt !== writeSignal ? 'aborted' : 'malformed-response',
            fields:
              attempt === writeSignal && received === undefined
                ? settingsAnswerIssues('file', DEVICE_SETTINGS, answer)
                : undefined,
          });
        }
        deviceGeneration += 1;
        if (device === before)
          publish(() => {
            device = received;
            deviceLost = false;
          });
        await rereadDevice?.();
      } catch (error) {
        const failure = classifyPublicApiError(error);
        const known = !publicApiChangeMayHaveApplied(failure);
        if (attempt === writeSignal) {
          deviceGeneration += 1;
          publish(() => {
            refused = known;
            deviceLost = !known;
          });
          void rereadDevice?.();
        }
        return problem(known && attempt === writeSignal ? 'refused' : 'unconfirmed', {
          sent: true,
          kind: failure.kind,
          source: failure.source,
          status: failure.status,
        });
      } finally {
        if (attempt === writeSignal)
          publish(() => {
            writing = false;
          });
      }
      if (attempt !== writeSignal) return problem('unconfirmed', { sent: true, kind: 'aborted' });
      return { status: 'applied', enabled: read('spelling.checkWhileTyping').value };
    },
    async addTrustedComputer(name: string): Promise<void> {
      const peer = connection;
      const trusted = read('links.trustedComputers');
      if (!peer || !trusted.canChange) throw new Error('trusted computers cannot be changed now');
      if (trusted.value.some((saved) => sameComputer(saved, name))) return;
      const before = device;
      const answer = await peer.client.device.settings.update(
        { set: { 'links.trustedComputers': [...trusted.value, name] } },
        { signal: writeSignal },
      );
      const received = readSettingsAnswer(DEVICE_SETTINGS, answer);
      deviceGeneration += 1;
      if (
        received === undefined ||
        received.unreadable ||
        !received.settings['links.trustedComputers']
      ) {
        void rereadDevice?.();
        throw new Error('the trusted computers change was not confirmed');
      }
      if (device === before)
        publish(() => {
          device = received;
          deviceLost = false;
        });
      await rereadDevice?.();
    },
    follow(peer: SettingsConnection): () => Promise<void> {
      const lifetime = new AbortController();
      connection = peer;
      let endpointLifetime = new AbortController();
      let retry: ReturnType<typeof setTimeout> | undefined;
      const cancelRetry = () => {
        clearTimeout(retry);
        retry = undefined;
      };
      let hadEndpoint = false;
      let readGeneration = 0;
      const failingReads = new Set<'account' | 'device'>();
      function follower(resource: 'account' | 'device') {
        return followResource(async (signal) => {
          const fresh = () => (resource === 'device' ? deviceGeneration : readGeneration);
          const attempt = fresh();
          if (!peer.endpoint.current()) return;
          const request = AbortSignal.any([signal, endpointLifetime.signal]);
          let accept: () => void;
          try {
            if (resource === 'account') {
              const answer = await peer.client.me.settings.get(undefined, { signal: request });
              const reading = readLocalMySettingsAnswer(ACCOUNT_SETTINGS, answer);
              if (!reading)
                throw new UnreadableSettingsAnswer(
                  'Invalid personal settings response',
                  settingsAnswerIssues('local-my', ACCOUNT_SETTINGS, answer),
                );
              accept = () => {
                account = reading;
                accountLost = false;
              };
            } else {
              const answer = await peer.client.device.settings.get(undefined, { signal: request });
              const reading = readSettingsAnswer(DEVICE_SETTINGS, answer);
              if (!reading)
                throw new UnreadableSettingsAnswer(
                  'Invalid device settings response',
                  settingsAnswerIssues('file', DEVICE_SETTINGS, answer),
                );
              accept = () => {
                cancelRetry();
                device = reading;
                deviceLost = false;
                refused = false;
              };
            }
          } catch (error) {
            if (signal.aborted || attempt !== fresh()) return;
            const unreadable = error instanceof UnreadableSettingsAnswer ? error : undefined;
            const { kind, source, status } = unreadable
              ? PUBLIC_API_UNREADABLE_ANSWER
              : classifyPublicApiError(error);
            if (!failingReads.has(resource)) {
              failingReads.add(resource);
              getLogger('personal-settings').warn(
                { resource, kind, source, status, fields: unreadable?.fields },
                'settings read failed',
              );
            }
            publish(() => {
              if (resource === 'device') deviceLost = true;
              else accountLost = true;
            });
            if (resource === 'device') {
              cancelRetry();
              if (
                kind === 'timeout' ||
                kind === 'network' ||
                kind === 'unavailable' ||
                (kind === 'internal' && status === 500)
              ) {
                retry = setTimeout(() => void deviceFollower.refresh(), BACKGROUND_RECONNECT_MS);
                retry.unref();
              }
            }
            return;
          }
          if (signal.aborted || attempt !== fresh()) return;
          if (failingReads.delete(resource))
            getLogger('personal-settings').info({ resource }, 'settings read recovered');
          publish(accept);
        }, lifetime.signal);
      }
      const accountFollower = follower('account');
      const deviceFollower = follower('device');
      rereadDevice = deviceFollower.refresh;
      const refresh = () => {
        readGeneration += 1;
        deviceGeneration += 1;
        void accountFollower.refresh();
        void deviceFollower.refresh();
      };
      const endpointChanged = () => {
        cancelRetry();
        endpointLifetime.abort();
        endpointLifetime = new AbortController();
        writeSignal = endpointLifetime.signal;
        const available = peer.endpoint.current() !== null;
        publish(() => {
          writing = false;
          if (!available || hadEndpoint) {
            deviceLost = true;
            accountLost = true;
          }
        });
        hadEndpoint = available;
        refresh();
      };
      const stopEndpoint = peer.endpoint.subscribe(endpointChanged);
      const stopChanges = peer.changes.onPersonalSettingsChanged(refresh);
      endpointChanged();
      return async () => {
        cancelRetry();
        endpointLifetime.abort();
        stopChanges();
        stopEndpoint();
        lifetime.abort();
        publish(() => {
          writing = false;
          connection = undefined;
          writeSignal = undefined;
          rereadDevice = undefined;
          deviceLost = true;
          accountLost = true;
        });
        await Promise.all([accountFollower.settled(), deviceFollower.settled()]);
      };
    },
  };
}
