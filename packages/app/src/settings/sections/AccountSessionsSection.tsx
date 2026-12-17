import {
  CLI_CLIENT_ID,
  DESKTOP_CLIENT_ID,
  REVIEWED_APP_HOSTS,
} from '@inkeep/openknowledge-core/cloud-constants';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { BadgeCheckIcon } from 'lucide-react';
import { useId, useRef } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { shellAccountApi } from '@/cloud-web/shell-data';
import { useShellSignOut } from '@/cloud-web/use-shell-sign-out';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import {
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { type AccountSession, endAccountSessionsOptions } from '@/lib/data/session-actions';
import { accountSessionsReadOptions, SessionListIncomplete } from '@/lib/data/settings-reads';
import { compareTimes, toDate } from '@/lib/time';
import { toast } from '@/lib/toast';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { browserSessionName } from './browser-session-name';

export function AccountSessionsSection({ accountId }: { readonly accountId: string }) {
  const { t, i18n } = useLingui();
  const sessionName = (session: AccountSession) =>
    session.kind === 'app'
      ? session.name || t`Unnamed app`
      : browserSessionName(session.userAgent, {
          unknown: t`Browser`,
          on: (browser, os) => t`${browser} on ${os}`,
        });
  const signOutDescription = (group: SessionGroup) => {
    const { name } = group;
    const kind = signInKind(group.latest);
    const count = group.sessions.length;
    if (count === 1) {
      switch (kind) {
        case 'browser':
          return t`You'll need to sign in again in that browser.`;
        case 'cli':
          return t`You'll need to sign in again from the CLI.`;
        case 'desktop':
          return t`You'll need to sign in again in OpenKnowledge Desktop.`;
        case 'other':
          return t`That ${name} session will be signed out.`;
      }
    }
    switch (kind) {
      case 'browser':
        return t`${plural(count, {
          one: `This signs out # ${name} sign-in.`,
          other: `This signs out all # ${name} sign-ins. They may be on different devices.`,
        })}`;
      case 'cli':
        return t`${plural(count, {
          one: `This signs out # ${name} sign-in.`,
          other: `This signs out all # ${name} sign-ins. You'll need to sign in again from the CLI.`,
        })}`;
      case 'desktop':
        return t`${plural(count, {
          one: `This signs out # ${name} sign-in.`,
          other: `This signs out all # ${name} sign-ins. You'll need to sign in again in OpenKnowledge Desktop.`,
        })}`;
      case 'other':
        return t`${plural(count, {
          one: `This signs out # ${name} sign-in.`,
          other: `This signs out all # ${name} sign-ins.`,
        })}`;
    }
  };
  const lastUsed = (session: AccountSession) => {
    if (session.current) return t`Active now`;
    const today = new Date(sessions.dataUpdatedAt);
    const date = toDate(session.lastActiveAt);
    if (date === null) return undefined;
    if (date.toDateString() === today.toDateString()) return t`Last used today`;
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return t`Last used yesterday`;
    const when = new Intl.DateTimeFormat(i18n.locale, {
      month: 'short',
      day: 'numeric',
      year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
    }).format(date);
    return t`Last used ${when}`;
  };
  const appMark = (session: AccountSession) => {
    if (session.kind === 'browser') return null;
    if (session.clientId === CLI_CLIENT_ID || session.clientId === DESKTOP_CLIENT_ID)
      return t`Official OpenKnowledge app`;
    if (session.trust !== 'verified_domain') return null;
    const url = URL.parse(session.clientId);
    if (url?.protocol !== 'https:' || !REVIEWED_APP_HOSTS.has(url.hostname)) return null;
    const { hostname } = url;
    return t`By ${hostname}`;
  };
  const descriptionPrefix = useId();
  const clients = { accountApi: shellAccountApi(accountId) };
  const sessions = useQuery(accountSessionsReadOptions(clients, accountId));
  const confirmation = useConfirmationRequest<SessionGroup>();
  const { request } = confirmation;
  const partial =
    sessions.data === undefined && sessions.error instanceof SessionListIncomplete
      ? sessions.error.read
      : undefined;
  const listedRows = sessions.data?.items ?? partial;
  const listed = listedRows === undefined ? undefined : knownRows(listedRows);
  const groups = listed === undefined ? [] : groupSessions(listed, sessionName);
  const target =
    request === null
      ? null
      : (groups.find((group) => group.key === request.target.key) ?? request.target);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const focusList = () => listHeading.current?.focus();
  const { busy: signingOut, requestSignOut, dialogs } = useShellSignOut(accountId, null);
  const end = useMutation({
    ...endAccountSessionsOptions(clients, accountId),
    onSuccess: () => {
      toast.show({ title: t`Signed out`, tone: 'success' });
      confirmation.settle();
    },
  });
  return (
    <SettingsSectionLayout entry="profile.sessions" searchUnit="whole" titleRef={listHeading}>
      {listed === undefined && sessions.isError ? (
        <ShellLoadError
          message={t`Couldn't load sessions.`}
          onRetry={() => void sessions.refetch()}
          onFocusedRetryLeave={focusList}
        />
      ) : listed === undefined ? (
        <SessionListPlaceholder />
      ) : (
        <>
          <SettingsActionGroup>
            {groups.map((group) => {
              const { latest: session, name: label } = group;
              const mark = appMark(session);
              const descriptionId = `${descriptionPrefix}-${session.id}`;
              return (
                <SettingsActionRow
                  key={group.key}
                  entry={null}
                  action={
                    <Button
                      variant="outline-mono"
                      size="sm"
                      focusableWhenDisabled
                      aria-busy={session.current ? signingOut : end.isPending}
                      aria-describedby={descriptionId}
                      disabled={
                        session.current ? signingOut : end.isPending || partial !== undefined
                      }
                      aria-label={
                        session.current ? t`Sign out ${label}, this session` : t`Sign out ${label}`
                      }
                      onClick={(event) => {
                        if (session.current) requestSignOut();
                        else {
                          end.reset();
                          confirmation.ask(group, event.currentTarget);
                        }
                      }}
                    >
                      {session.current && signingOut ? t`Signing out` : t`Sign out`}
                    </Button>
                  }
                >
                  <SettingsRowLabel
                    descriptionId={descriptionId}
                    label={
                      session.current || mark !== null ? (
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{label}</span>
                          {mark !== null && (
                            <Tooltip>
                              <TooltipTrigger
                                render={<span />}
                                role="img"
                                tabIndex={0}
                                aria-label={mark}
                                className="inline-flex shrink-0"
                              >
                                <BadgeCheckIcon
                                  className="size-3.5 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              </TooltipTrigger>
                              <TooltipContent>{mark}</TooltipContent>
                            </Tooltip>
                          )}
                          {session.current && (
                            <Badge variant="gray" size="sm">
                              {t`This session`}
                            </Badge>
                          )}
                        </span>
                      ) : (
                        label
                      )
                    }
                    description={lastUsed(session)}
                  />
                </SettingsActionRow>
              );
            })}
          </SettingsActionGroup>
          {partial === undefined ? null : (
            <ShellLoadError
              message={t`Only some of your sessions loaded. Load them all to sign out other sessions.`}
              onRetry={() => void sessions.refetch()}
              onFocusedRetryLeave={focusList}
            />
          )}
        </>
      )}
      {dialogs}
      {request === null || target === null ? null : (
        <ConfirmationDialog
          open={request.open}
          onOpenChange={(open) => {
            if (!open) confirmation.close();
          }}
          title={t`Sign out ${target.name}?`}
          description={signOutDescription(target)}
          action={t`Sign out`}
          pendingAction={t`Signing out`}
          destructive
          pending={end.isPending}
          failure={end.isError ? t`Couldn't sign out. Try again.` : null}
          onConfirm={() => end.mutate(target.sessions)}
          finalFocus={() => confirmationReturnFocus(request, listHeading.current)}
        />
      )}
    </SettingsSectionLayout>
  );
}

function signInKind(session: AccountSession): 'browser' | 'cli' | 'desktop' | 'other' {
  if (session.kind === 'browser') return 'browser';
  if (session.clientId === CLI_CLIENT_ID) return 'cli';
  if (session.clientId === DESKTOP_CLIENT_ID) return 'desktop';
  return 'other';
}

function SessionListPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          {[0, 1, 2, 3].map((row) => (
            <SettingsActionRowSkeleton key={row} value="short" />
          ))}
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}

interface SessionGroup {
  readonly key: string;
  readonly name: string;
  readonly latest: AccountSession;
  readonly sessions: AccountSession[];
}

function groupSessions(
  sessions: readonly AccountSession[],
  sessionName: (session: AccountSession) => string,
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const session of sessions.toSorted(
    (a, b) => Number(b.current) - Number(a.current) || compareTimes(b.lastActiveAt, a.lastActiveAt),
  )) {
    const name = sessionName(session);
    const key = session.current
      ? `current:${session.id}`
      : session.kind === 'app'
        ? `app:${session.clientId}`
        : `browser:${name}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { key, name, latest: session, sessions: [session] });
    else group.sessions.push(session);
  }
  return [...groups.values()];
}
