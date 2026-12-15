import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import {
  type PersonNameProblem,
  personNameProblem,
  type SetupRequestFailure,
  type TeamNameProblem,
  teamNameProblem,
} from './setup-workspace';

export type CompanyAccess =
  | { readonly kind: 'not-offered' }
  | { readonly kind: 'offered'; readonly domain: string; readonly on: boolean };

export type CreateRefusal = Exclude<SetupRequestFailure, { readonly reason: 'signed-out' }>;

export type CreateFailure = Exclude<CreateRefusal, { readonly reason: 'invalid-name' }>;

export type CreateNameProblem = TeamNameProblem | 'rejected';

export interface CreateFormState {
  readonly start: WorkspaceKind;
  readonly asksAboutPerson: boolean;
  readonly personName: string;
  readonly teamName: string;
  readonly companyAccess: CompanyAccess;
  readonly newsletter: boolean;
  readonly personNameProblem: PersonNameProblem | null;
  readonly nameProblem: CreateNameProblem | null;
  readonly failure: CreateFailure | null;
}

export type CreateFormEvent =
  | { readonly kind: 'start-chosen'; readonly start: WorkspaceKind }
  | { readonly kind: 'person-name-edited'; readonly personName: string }
  | { readonly kind: 'name-edited'; readonly teamName: string }
  | { readonly kind: 'company-access-switched'; readonly on: boolean }
  | { readonly kind: 'newsletter-switched'; readonly on: boolean }
  | { readonly kind: 'submitted' }
  | { readonly kind: 'join-submitted' }
  | { readonly kind: 'refused'; readonly refusal: CreateRefusal };

export type CreateSubmission =
  | {
      readonly kind: 'invalid';
      readonly personName: PersonNameProblem | null;
      readonly teamName: TeamNameProblem | null;
    }
  | {
      readonly kind: 'ready';
      readonly personName: string | null;
      readonly newsletter: boolean;
      readonly input: {
        readonly kind: WorkspaceKind;
        readonly teamName: string;
        readonly companyAccessDomain: string | null;
      };
    };

export function initialCreateForm(input: {
  readonly start: WorkspaceKind;
  readonly asksAboutPerson: boolean;
  readonly personName: string;
  readonly teamName: string;
  readonly companyDomain: string | null;
}): CreateFormState {
  return {
    start: input.start,
    asksAboutPerson: input.asksAboutPerson,
    personName: input.personName,
    teamName: input.teamName,
    companyAccess:
      input.companyDomain === null
        ? { kind: 'not-offered' }
        : { kind: 'offered', domain: input.companyDomain, on: true },
    newsletter: false,
    personNameProblem: null,
    nameProblem: null,
    failure: null,
  };
}

export function hasDetailsStep(state: CreateFormState): boolean {
  return state.asksAboutPerson || state.start === 'team';
}

export function readCreateSubmission(state: CreateFormState): CreateSubmission {
  const personName = state.asksAboutPerson ? personNameProblem(state.personName) : null;
  const teamName = state.start === 'team' ? teamNameProblem(state.teamName) : null;
  if (personName !== null || teamName !== null) return { kind: 'invalid', personName, teamName };
  const { companyAccess } = state;
  return {
    kind: 'ready',
    personName: state.asksAboutPerson ? state.personName.trim() : null,
    newsletter: state.asksAboutPerson && state.newsletter,
    input: {
      kind: state.start,
      teamName: state.teamName,
      companyAccessDomain:
        companyAccess.kind === 'offered' && companyAccess.on ? companyAccess.domain : null,
    },
  };
}

function failureAfterStart(
  failure: CreateFailure | null,
  start: WorkspaceKind,
): CreateFailure | null {
  if (start === 'team' && failure?.reason === 'personal-workspace-limit') return null;
  return failure;
}

export function transitionCreateForm(
  state: CreateFormState,
  event: CreateFormEvent,
): CreateFormState {
  switch (event.kind) {
    case 'start-chosen':
      return {
        ...state,
        start: event.start,
        failure: failureAfterStart(state.failure, event.start),
      };
    case 'person-name-edited':
      return {
        ...state,
        personName: event.personName,
        personNameProblem:
          state.personNameProblem === null ? null : personNameProblem(event.personName),
      };
    case 'name-edited':
      return {
        ...state,
        teamName: event.teamName,
        nameProblem: state.nameProblem === null ? null : teamNameProblem(event.teamName),
      };
    case 'company-access-switched':
      return state.companyAccess.kind === 'offered'
        ? { ...state, companyAccess: { ...state.companyAccess, on: event.on } }
        : state;
    case 'newsletter-switched':
      return { ...state, newsletter: event.on };
    case 'submitted': {
      const submission = readCreateSubmission(state);
      const problems =
        submission.kind === 'invalid' ? submission : { personName: null, teamName: null };
      return {
        ...state,
        failure: null,
        personNameProblem: problems.personName,
        nameProblem: state.start === 'team' ? problems.teamName : state.nameProblem,
      };
    }
    case 'join-submitted':
      return {
        ...state,
        personNameProblem: personNameProblem(state.personName),
      };
    case 'refused': {
      const { refusal } = event;
      return refusal.reason === 'invalid-name'
        ? { ...state, nameProblem: 'rejected' }
        : { ...state, failure: refusal };
    }
  }
}
