import { decideCustomName } from '@inkeep/openknowledge-core/account-name';
import type {
  CompanyDomainRefusal,
  PublicApiClient,
  PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import {
  emailCompanyLabel,
  isUnclaimableWorkspaceAlias,
  teamWorkspaceAliasBase,
  withAliasSuffix,
} from '@inkeep/openknowledge-core/public-api-alias';
import { WORKSPACE_KINDS, type WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { isUnauthorized } from '@/components/launcher/web-launcher-data';
import type { WorkspacePlan } from '@/components/workspace-plan/plan';
import { queryClient } from '@/lib/data/query-client';
import { endAccountSession } from '@/lib/data/resource';
import {
  fileInvitationsForYouReadOptions,
  invitationsForYouReadOptions,
  type KnownWorkspace,
  readPlanOffers,
} from '@/lib/data/settings-reads';
import {
  type ClassifiedAnswerFailure,
  classifyInvitationAnswerFailure,
  type SeatFailure,
} from '@/lib/invitation-answer-failure';
import { classifyInvitationEmail, type InvitationEmail } from '@/lib/invitation-email-state';
import type { PlanOffers } from '@/lib/plan-offers';
import {
  definedFailureData,
  type PublicApiFailure,
  type PublicApiModule,
} from '@/lib/public-api-failure-data';
import { submitSubscribe } from '@/lib/subscribe';

export const SETUP_PATH = '/setup';

export const TEAM_NAME_MAX_LENGTH = 120;

const SETUP_NOTICES = ['invitation-declined', 'invitation-ended'] as const;

export type SetupNotice = (typeof SETUP_NOTICES)[number];

function parseSetupNotice(value: unknown): SetupNotice | null {
  return SETUP_NOTICES.find((candidate) => candidate === value) ?? null;
}

export function readSetupNotice(search: string): SetupNotice | null {
  return parseSetupNotice(new URLSearchParams(search).get('notice'));
}

const SETUP_STEPS = ['join', 'join-details', 'create', 'details'] as const;

export type SetupStep = (typeof SETUP_STEPS)[number];

export interface SetupStepNavigation {
  readonly step: SetupStep;
  readonly go: (step: SetupStep) => void;
  readonly replace: (step: SetupStep) => void;
  readonly back: () => void;
}

export function parseSetupStep(value: unknown): SetupStep {
  return SETUP_STEPS.find((candidate) => candidate === value) ?? 'join';
}

export function readSetupStep(search: string): SetupStep {
  return parseSetupStep(new URLSearchParams(search).get('step'));
}

export interface SetupRouteSearch {
  step?: Exclude<SetupStep, 'join'>;
  notice?: SetupNotice;
  start?: Exclude<WorkspaceKind, 'personal'>;
  join?: string;
}

function parseSetupJoin(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function readSetupJoin(search: string): string | null {
  return parseSetupJoin(new URLSearchParams(search).get('join'));
}

function parseSetupStart(value: unknown): WorkspaceKind {
  return WORKSPACE_KINDS.find((candidate) => candidate === value) ?? 'personal';
}

export function setupRouteSearch(search: Record<string, unknown>): SetupRouteSearch {
  const step = parseSetupStep(search.step);
  const notice = parseSetupNotice(search.notice);
  const start = parseSetupStart(search.start);
  const join = parseSetupJoin(search.join);
  return {
    ...(step === 'join' ? {} : { step }),
    ...(notice === null ? {} : { notice }),
    ...(start === 'personal' ? {} : { start }),
    ...(join === null ? {} : { join }),
  };
}

export function readSetupStart(search: string): WorkspaceKind {
  return parseSetupStart(new URLSearchParams(search).get('start'));
}

export type ExistingWorkspaces = 'some' | 'none' | 'unknown';

export type SetupAccountState =
  | { readonly status: 'signed-out' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'signed-in';
      readonly userId: string;
      readonly email: string;
      readonly name: string;
      readonly companyDomain: string | null;
      readonly workspaces: ExistingWorkspaces;
      readonly joinable: JoinableWorkspaces;
      readonly offers: PlanOffers | null;
    };

export async function loadSetupAccount(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<SetupAccountState> {
  try {
    const [me, workspaces, joinable, offers] = await Promise.all([
      api.me.get(undefined, { signal }).then(async (account) => {
        const scope = { accountId: account.id };
        await Promise.allSettled([
          queryClient.query(invitationsForYouReadOptions({ accountApi: api }, scope)),
          queryClient.query(fileInvitationsForYouReadOptions({ accountApi: api }, scope)),
        ]);
        return account;
      }),
      loadExistingWorkspaces(api, signal),
      loadJoinableWorkspaces(api, signal),
      loadPlanOffers(api, signal),
    ]);
    return {
      status: 'signed-in',
      userId: me.id,
      email: me.email,
      name: me.name,
      companyDomain: me.companyDomain,
      workspaces,
      joinable,
      offers,
    };
  } catch (error) {
    signal.throwIfAborted();
    if (!isUnauthorized(error)) return { status: 'unavailable' };
    endAccountSession();
    return { status: 'signed-out' };
  }
}

export async function loadSubscribedToMarketing(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { settings } = await api.me.settings.get(undefined, { signal });
    return settings['emails.subscribedToMarketing']?.value ?? false;
  } catch (error) {
    if (signal.aborted) return false;
    console.warn('[setup] whether you subscribed to marketing emails is unavailable', error);
    return false;
  }
}

async function loadExistingWorkspaces(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<ExistingWorkspaces> {
  try {
    const page = await api.workspaces.list({ limit: 1 }, { signal });
    return page.items.length > 0 ? 'some' : 'none';
  } catch (error) {
    signal.throwIfAborted();
    if (isUnauthorized(error)) throw error;
    console.warn('[setup] workspaces you belong to unavailable', error);
    return 'unknown';
  }
}

export function recheckExistingWorkspaces(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<ExistingWorkspaces> {
  return loadExistingWorkspaces(api, signal).catch((error: unknown): ExistingWorkspaces => {
    if (!signal.aborted)
      console.warn('[setup] workspaces you belong to could not be checked again', error);
    return 'unknown';
  });
}

async function loadPlanOffers(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<PlanOffers | null> {
  try {
    return await readPlanOffers({ accountApi: api }, signal);
  } catch (error) {
    signal.throwIfAborted();
    console.warn('[setup] plans offered to new workspaces unavailable', error);
    return null;
  }
}

export type TeamNameSuggestion =
  | { readonly kind: 'company'; readonly name: string }
  | { readonly kind: 'personal'; readonly firstName: string };

export function suggestTeamName(account: {
  readonly email: string;
  readonly name: string;
}): TeamNameSuggestion {
  const company = emailCompanyLabel(account.email);
  if (company) return { kind: 'company', name: company };
  const named = account.name.trim().split(/\s+/)[0];
  if (named) return { kind: 'personal', firstName: named };
  const mailbox = account.email.slice(0, Math.max(account.email.lastIndexOf('@'), 0));
  const word = mailbox.split(/[._+-]/)[0] || mailbox;
  return { kind: 'personal', firstName: word.charAt(0).toUpperCase() + word.slice(1) };
}

export function workspaceAliasPreview(teamName: string): string {
  const base = teamWorkspaceAliasBase(teamName);
  return isUnclaimableWorkspaceAlias(base) ? withAliasSuffix(base, '-2') : base;
}

export function suggestPersonName(account: {
  readonly email: string;
  readonly name: string;
}): string {
  const name = account.name.trim();
  if (name !== '' && name !== account.email) return name;
  return account.email
    .slice(0, Math.max(account.email.lastIndexOf('@'), 0))
    .split(/[._+-]+/)
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export type PersonNameProblem = 'empty' | 'too-long' | 'unusable';

export function personNameProblem(name: string): PersonNameProblem | null {
  if (name.trim() === '') return 'empty';
  switch (decideCustomName(name, undefined).kind) {
    case 'set':
      return null;
    case 'too_long':
      return 'too-long';
    case 'invalid':
      return 'unusable';
  }
}

export type SavedPersonName = 'saved' | 'not-saved' | 'signed-out';

export async function savePersonName(api: PublicApiClient, name: string): Promise<SavedPersonName> {
  try {
    await api.me.update({ name });
    return 'saved';
  } catch (error) {
    if (isUnauthorized(error)) return 'signed-out';
    console.warn('[setup] your name could not be saved', error);
    return 'not-saved';
  }
}

const SUBSCRIBE_WAIT_MS = 5_000;

async function settledWithinWait<Value>(work: Promise<Value>): Promise<Value | undefined> {
  const waited = Promise.withResolvers<undefined>();
  const limit = setTimeout(() => waited.resolve(undefined), SUBSCRIBE_WAIT_MS);
  try {
    return await Promise.race([work, waited.promise]);
  } finally {
    clearTimeout(limit);
  }
}

async function recordMarketingSubscription(api: PublicApiClient): Promise<void> {
  try {
    await api.me.settings.update({ set: { 'emails.subscribedToMarketing': true } });
  } catch (error) {
    console.warn('[setup] your subscription to marketing emails was not recorded', error);
  }
}

export async function subscribeBeforeLeavingSetup(
  api: PublicApiClient,
  email: string,
): Promise<void> {
  const signUp = submitSubscribe(email, 'onboarding');
  const recorded = signUp.then((result) =>
    result.ok ? recordMarketingSubscription(api) : undefined,
  );
  const result = await settledWithinWait(signUp);
  if (result?.ok) await settledWithinWait(recorded);
}

export type TeamNameProblem = 'empty' | 'too-long';

export function teamNameProblem(name: string): TeamNameProblem | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.length > TEAM_NAME_MAX_LENGTH) return 'too-long';
  return null;
}

export type CreatedCompanyAccess =
  | { readonly kind: 'not-requested' }
  | { readonly kind: 'approved'; readonly domain: string }
  | {
      readonly kind: 'refused';
      readonly domain: string;
      readonly reason: CompanyDomainRefusal['reason'];
    }
  | { readonly kind: 'failed'; readonly domain: string }
  | { readonly kind: 'signed-out'; readonly domain: string }
  | { readonly kind: 'unconfirmed'; readonly domain: string };

export interface CreatedWorkspace {
  readonly id: string;
  readonly name: string;
  readonly alias: string;
  readonly plan: WorkspacePlan;
  readonly companyAccess: CreatedCompanyAccess;
}

type RequestFailure =
  | { readonly reason: 'signed-out' }
  | { readonly reason: 'unavailable' }
  | { readonly reason: 'unconfirmed' }
  | { readonly reason: 'failed' };

export type SetupRequestFailure =
  | RequestFailure
  | { readonly reason: 'offline' }
  | { readonly reason: 'invalid-name' }
  | { readonly reason: 'membership-limit' }
  | { readonly reason: 'personal-workspace-limit' };

export type CreateWorkspaceResult =
  | { readonly ok: true; readonly workspace: CreatedWorkspace }
  | ({ readonly ok: false } & SetupRequestFailure);

async function classifyFailure(
  error: unknown,
  offlineBeforeCall: boolean,
): Promise<{
  readonly publicApi: PublicApiModule;
  readonly failure: PublicApiFailure;
  readonly offline: boolean;
}> {
  const publicApi = await import('@inkeep/openknowledge-core/public-api');
  const failure = publicApi.classifyPublicApiError(error);
  return {
    publicApi,
    failure,
    offline: offlineBeforeCall && failure.source === 'transport' && failure.kind === 'network',
  };
}

function requestFailure(publicApi: PublicApiModule, failure: PublicApiFailure): RequestFailure {
  if (failure.kind === 'unauthorized') return { reason: 'signed-out' };
  if (publicApi.publicApiChangeMayHaveApplied(failure)) return { reason: 'unconfirmed' };
  if (failure.kind === 'unavailable' || failure.kind === 'rate-limited')
    return { reason: 'unavailable' };
  return { reason: 'failed' };
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

const OWNER_GRANT_POLL_MS = 2_000;
const OWNER_GRANT_WAIT_MS = 30_000;

type CreatedWorkspaceReceipt = PublicApiOutputs['workspaces']['create'] & {
  workspace: KnownWorkspace;
};

type OwnerGrant = 'ready' | 'not-ready' | 'signed-out';

async function readOwnerGrant(
  api: PublicApiClient,
  workspaceId: string,
  signal: AbortSignal,
): Promise<OwnerGrant> {
  try {
    const [workspace, publicApi] = await Promise.all([
      api.workspaces.get({ workspaceId }, { signal }),
      import('@inkeep/openknowledge-core/public-api'),
    ]);
    if (workspace.kind !== 'team') return 'not-ready';
    return publicApi.can(
      publicApi.readWorkspaceCapabilities(workspace.capabilities),
      'manageCompanyDomains',
    )
      ? 'ready'
      : 'not-ready';
  } catch (error) {
    const { failure } = await classifyFailure(error, false);
    return failure.kind === 'unauthorized' ? 'signed-out' : 'not-ready';
  }
}

async function ownerGrant(
  api: PublicApiClient,
  created: CreatedWorkspaceReceipt,
): Promise<OwnerGrant> {
  if (created.membershipState === 'applied') return 'ready';
  const deadline = new AbortController();
  const expired = new Promise<'not-ready'>((resolve) => {
    deadline.signal.addEventListener('abort', () => resolve('not-ready'), { once: true });
  });
  const cutoff = performance.now() + OWNER_GRANT_WAIT_MS;
  const pastCutoff = () => deadline.signal.aborted || performance.now() >= cutoff;
  const expiry = setTimeout(() => deadline.abort(), OWNER_GRANT_WAIT_MS);
  try {
    while (!pastCutoff()) {
      const grant = await Promise.race([
        readOwnerGrant(api, created.workspace.id, deadline.signal),
        expired,
      ]);
      if (grant === 'signed-out') return grant;
      if (pastCutoff()) return 'not-ready';
      if (grant === 'ready') return grant;
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, OWNER_GRANT_POLL_MS)),
        expired,
      ]);
    }
    return 'not-ready';
  } finally {
    clearTimeout(expiry);
    deadline.abort();
  }
}

async function approveCompanyAccess(
  api: PublicApiClient,
  created: CreatedWorkspaceReceipt,
  domain: string | null,
): Promise<CreatedCompanyAccess> {
  if (domain === null) return { kind: 'not-requested' };
  const grant = await ownerGrant(api, created);
  if (grant === 'signed-out') return { kind: 'signed-out', domain };
  if (grant === 'not-ready') return { kind: 'failed', domain };
  const workspaceId = created.workspace.id;
  try {
    await api.workspaces.companyDomains.approve({ workspaceId, domain });
    return { kind: 'approved', domain };
  } catch (error) {
    const { publicApi, failure } = await classifyFailure(error, false);
    const refusal =
      failure.kind === 'conflict'
        ? publicApi.CAUSES.COMPANY_DOMAIN_REFUSED.data.safeParse(definedFailureData(failure)).data
        : undefined;
    if (refusal !== undefined) return { kind: 'refused', domain, reason: refusal.domainRefusal };
    if (failure.kind === 'unauthorized') return { kind: 'signed-out', domain };
    return publicApi.publicApiChangeMayHaveApplied(failure)
      ? { kind: 'unconfirmed', domain }
      : { kind: 'failed', domain };
  }
}

export async function createSetupWorkspace(
  api: PublicApiClient,
  input: {
    readonly kind: WorkspaceKind;
    readonly teamName: string;
    readonly companyAccessDomain: string | null;
  },
): Promise<CreateWorkspaceResult> {
  const offlineBeforeCall = isOffline();
  const companyAccessDomain = input.kind === 'team' ? input.companyAccessDomain : null;
  try {
    const created = await api.workspaces.create({
      body:
        input.kind === 'team'
          ? { kind: 'team', name: input.teamName.trim() }
          : { kind: 'personal' },
    });
    if (created.workspace.kind !== input.kind) return { ok: false, reason: 'unconfirmed' };
    return {
      ok: true,
      workspace: {
        ...created.workspace,
        companyAccess: await approveCompanyAccess(
          api,
          { ...created, workspace: created.workspace },
          companyAccessDomain,
        ),
      },
    };
  } catch (error) {
    const { publicApi, failure, offline } = await classifyFailure(error, offlineBeforeCall);
    if (offline) return { ok: false, reason: 'offline' };
    if (failure.kind === 'conflict') {
      const { reason } = publicApi.decodeRefusal(definedFailureData(failure));
      if (reason === 'workspace_membership_limit') return { ok: false, reason: 'membership-limit' };
      if (reason === 'personal_workspace_limit')
        return { ok: false, reason: 'personal-workspace-limit' };
    }
    if (failure.kind === 'invalid-request' && input.kind === 'team')
      return { ok: false, reason: 'invalid-name' };
    return { ok: false, ...requestFailure(publicApi, failure) };
  }
}

export type JoinableWorkspace =
  PublicApiOutputs['me']['joinableWorkspaces']['list']['items'][number];

export const JOINABLE_PAGE_SIZE = 100;
export const JOINABLE_MAX_PAGES = 5;

type JoinableWorkspaces =
  | {
      readonly status: 'loaded';
      readonly items: readonly JoinableWorkspace[];
      readonly truncated: boolean;
    }
  | { readonly status: 'failed' };

async function loadJoinableWorkspaces(
  api: PublicApiClient,
  signal: AbortSignal,
): Promise<JoinableWorkspaces> {
  const items: JoinableWorkspace[] = [];
  try {
    const { paginate } = await import('@inkeep/openknowledge-core/public-api');
    for await (const workspace of paginate(
      (input) => api.me.joinableWorkspaces.list(input, { signal }),
      { limit: JOINABLE_PAGE_SIZE },
    )) {
      items.push(workspace);
      if (items.length === JOINABLE_PAGE_SIZE * JOINABLE_MAX_PAGES)
        return { status: 'loaded', items, truncated: true };
    }
    return { status: 'loaded', items, truncated: false };
  } catch (error) {
    signal.throwIfAborted();
    console.warn('[setup] joinable workspaces unavailable', error);
    return { status: 'failed' };
  }
}

export type JoinFailure =
  | RequestFailure
  | SeatFailure
  | { readonly reason: 'offline' }
  | { readonly reason: 'not-eligible' }
  | { readonly reason: 'membership-limit' }
  | { readonly reason: 'invitation-blocked' }
  | { readonly reason: 'brain-access-blocked' }
  | { readonly reason: 'brain-setting-up' };

export type JoinWorkspaceResult =
  | { readonly ok: true; readonly membershipApplied: boolean }
  | ({ readonly ok: false } & JoinFailure);

export async function joinSetupWorkspace(
  api: PublicApiClient,
  workspaceId: string,
): Promise<JoinWorkspaceResult> {
  const offlineBeforeCall = isOffline();
  try {
    const { membershipState } = await api.workspaces.join({ workspaceId });
    return { ok: true, membershipApplied: membershipState === 'applied' };
  } catch (error) {
    const publicApi = await import('@inkeep/openknowledge-core/public-api');
    const failure = classifyInvitationAnswerFailure(
      publicApi,
      publicApi.classifyPublicApiError(error),
      offlineBeforeCall,
    );
    return { ok: false, ...joinFailure(failure) };
  }
}

function joinFailure(failure: ClassifiedAnswerFailure): JoinFailure {
  switch (failure.kind) {
    case 'offline':
    case 'signed-out':
    case 'unconfirmed':
    case 'failed':
      return { reason: failure.kind };
    case 'unavailable':
      return failure.seat ?? { reason: 'unavailable' };
    case 'refused':
      if (failure.status === 'not-found') return { reason: 'not-eligible' };
      if (failure.status === 'forbidden') return { reason: 'invitation-blocked' };
      if (failure.refusal.kind === 'seat') return failure.refusal.seat;
      if (failure.refusal.kind === 'membership-limit') return { reason: 'membership-limit' };
      if (
        failure.refusal.kind === 'held' &&
        (failure.refusal.holdUp.reason === 'brain-access-blocked' ||
          failure.refusal.holdUp.reason === 'brain-setting-up')
      )
        return { reason: failure.refusal.holdUp.reason };
      return { reason: 'failed' };
  }
}

const INVITATION_CREATION_LIMITS = ['workspace', 'email', 'inviter'] as const;

type InvitationCreationLimit = (typeof INVITATION_CREATION_LIMITS)[number];

function isInvitationCreationLimit(limit: string): limit is InvitationCreationLimit {
  return (INVITATION_CREATION_LIMITS as readonly string[]).includes(limit);
}

export type InviteOutcome =
  | { readonly status: 'sent' }
  | { readonly status: 'not-emailed'; readonly invitationUrl: string | null }
  | { readonly status: 'email-unconfirmed'; readonly invitationUrl: string | null }
  | {
      readonly status: 'limit';
      readonly limit: InvitationCreationLimit;
      readonly maximum: number;
      readonly retryAt: string;
    }
  | { readonly status: 'busy' }
  | { readonly status: 'already-invited' }
  | { readonly status: 'already-member' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'gone' }
  | { readonly status: 'refused'; readonly reason: 'outside_company_domains' }
  | { readonly status: 'unconfirmed' }
  | {
      readonly status: 'failed';
      readonly reason: 'signed-out' | 'unavailable' | 'failed';
    };

export interface InviteResult {
  readonly email: string;
  readonly outcome: InviteOutcome;
}

export function inviteNeedsRetry(outcome: InviteOutcome): boolean {
  switch (outcome.status) {
    case 'limit':
    case 'busy':
    case 'forbidden':
    case 'gone':
    case 'refused':
    case 'failed':
      return true;
    case 'sent':
    case 'not-emailed':
    case 'email-unconfirmed':
    case 'already-invited':
    case 'already-member':
    case 'unconfirmed':
      return false;
  }
}

function inviteFailure(
  publicApi: PublicApiModule,
  failure: PublicApiFailure,
  error: unknown,
): InviteOutcome {
  if (publicApi.scopeNotFoundResource(error) === 'workspace') return { status: 'gone' };
  if (failure.kind === 'conflict') {
    const data = definedFailureData(failure);
    if (publicApi.isWorkspaceRuleRefusal(data)) return { status: 'forbidden' };
    const refusal = publicApi.decodeRefusal(data);
    if (
      refusal.reason === 'invitation_limit' &&
      refusal.limit !== undefined &&
      isInvitationCreationLimit(refusal.limit) &&
      refusal.maximum !== undefined
    )
      return {
        status: 'limit',
        limit: refusal.limit,
        maximum: refusal.maximum,
        retryAt: refusal.retryAt,
      };
    if (refusal.reason === 'recipient_is_member') return { status: 'already-member' };
    return refusal.reason === 'already_invited'
      ? { status: 'already-invited' }
      : { status: 'busy' };
  }
  if (failure.kind === 'forbidden') {
    const refusal = publicApi.MemberInvitationRefusalSchema.loose().safeParse(
      definedFailureData(failure),
    );
    return refusal.success
      ? { status: 'refused', reason: refusal.data.reason }
      : { status: 'forbidden' };
  }
  const request = requestFailure(publicApi, failure);
  return request.reason === 'unconfirmed'
    ? { status: 'unconfirmed' }
    : { status: 'failed', reason: request.reason };
}

function stopsTheBatch(outcome: InviteOutcome): boolean {
  switch (outcome.status) {
    case 'limit':
      return outcome.limit !== 'email';
    case 'forbidden':
    case 'gone':
      return true;
    case 'failed':
      return outcome.reason === 'signed-out';
    case 'sent':
    case 'not-emailed':
    case 'email-unconfirmed':
    case 'busy':
    case 'already-invited':
    case 'already-member':
    case 'refused':
    case 'unconfirmed':
      return false;
  }
}

function deliveredOutcome(delivery: InvitationEmail): InviteOutcome {
  switch (delivery.kind) {
    case 'not-sent':
      return { status: 'not-emailed', invitationUrl: delivery.invitationUrl };
    case 'unconfirmed':
      return { status: 'email-unconfirmed', invitationUrl: delivery.invitationUrl };
    case 'sent':
      return { status: 'sent' };
  }
}

export interface InviteBatch {
  readonly results: readonly InviteResult[];
  readonly offline: readonly string[];
}

export async function sendWorkspaceInvitations(
  api: PublicApiClient,
  workspaceId: string,
  emails: readonly string[],
): Promise<InviteBatch> {
  const results: InviteResult[] = [];
  let stopped: InviteOutcome | null = null;
  for (const [index, email] of emails.entries()) {
    if (stopped !== null) {
      results.push({ email, outcome: stopped });
      continue;
    }
    const offlineBeforeCall = isOffline();
    try {
      const created = await api.workspaces.invitations.create({
        workspaceId,
        kind: 'workspace',
        email,
        role: 'member',
        brains: [],
      });
      results.push({
        email,
        outcome: deliveredOutcome(classifyInvitationEmail(created)),
      });
    } catch (error) {
      const { publicApi, failure, offline } = await classifyFailure(error, offlineBeforeCall);
      if (offline) return { results, offline: emails.slice(index) };
      const outcome = inviteFailure(publicApi, failure, error);
      if (stopsTheBatch(outcome)) stopped = outcome;
      results.push({ email, outcome });
    }
  }
  return { results, offline: [] };
}
