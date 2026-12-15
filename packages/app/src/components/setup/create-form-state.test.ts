import { ACCOUNT_NAME_MAX_LENGTH } from '@inkeep/openknowledge-core/account-name';
import { describe, expect, test } from 'vitest';
import {
  type CreateFailure,
  type CreateFormEvent,
  type CreateFormState,
  hasDetailsStep,
  initialCreateForm,
  readCreateSubmission,
  transitionCreateForm,
} from './create-form-state';
import { TEAM_NAME_MAX_LENGTH } from './setup-workspace';

function run(state: CreateFormState, ...events: readonly CreateFormEvent[]): CreateFormState {
  return events.reduce(transitionCreateForm, state);
}

const PERSON = { asksAboutPerson: true, personName: 'Ada Park' };
const personal = initialCreateForm({
  ...PERSON,
  start: 'personal',
  teamName: 'Acme',
  companyDomain: null,
});
const team = initialCreateForm({
  ...PERSON,
  start: 'team',
  teamName: 'Acme',
  companyDomain: 'acme.test',
});
const NOT_ABOUT_THE_TEAM: readonly CreateFailure[] = [
  { reason: 'offline' },
  { reason: 'unavailable' },
  { reason: 'unconfirmed' },
  { reason: 'failed' },
  { reason: 'membership-limit' },
];

describe('the create-workspace form', () => {
  test('starts with the choice the link asked for, the suggested names, company access on and the newsletter off', () => {
    expect(personal).toEqual({
      ...PERSON,
      start: 'personal',
      teamName: 'Acme',
      companyAccess: { kind: 'not-offered' },
      newsletter: false,
      personNameProblem: null,
      nameProblem: null,
      failure: null,
    });
    expect(team.companyAccess).toEqual({ kind: 'offered', domain: 'acme.test', on: true });
  });

  test('joining a workspace asks for a missing name and leaves the team name alone', () => {
    const nameless = run(
      team,
      { kind: 'person-name-edited', personName: ' ' },
      { kind: 'name-edited', teamName: '' },
      { kind: 'join-submitted' },
    );
    expect(nameless.personNameProblem).not.toBeNull();
    expect(nameless.nameProblem).toBeNull();
    const named = run(
      nameless,
      { kind: 'person-name-edited', personName: 'Ada Park' },
      { kind: 'join-submitted' },
    );
    expect(named.personNameProblem).toBeNull();
  });

  test('creates a personal workspace without a name or company access', () => {
    expect(readCreateSubmission(personal)).toEqual({
      kind: 'ready',
      personName: 'Ada Park',
      newsletter: false,
      input: { kind: 'personal', teamName: 'Acme', companyAccessDomain: null },
    });
  });

  test('creates a team with company access only while it is switched on', () => {
    expect(readCreateSubmission(team)).toEqual({
      kind: 'ready',
      personName: 'Ada Park',
      newsletter: false,
      input: { kind: 'team', teamName: 'Acme', companyAccessDomain: 'acme.test' },
    });
    const off = run(team, { kind: 'company-access-switched', on: false });
    expect(off.companyAccess).toEqual({ kind: 'offered', domain: 'acme.test', on: false });
    expect(readCreateSubmission(off)).toMatchObject({ input: { companyAccessDomain: null } });
    expect(run(personal, { kind: 'company-access-switched', on: false })).toBe(personal);
  });

  test.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['a'.repeat(TEAM_NAME_MAX_LENGTH + 1), 'too-long'],
  ] as const)('holds back a team named %j and shows %s on submit', (name, problem) => {
    const edited = run(team, { kind: 'name-edited', teamName: name });
    expect(edited.nameProblem).toBeNull();
    expect(readCreateSubmission(edited)).toEqual({
      kind: 'invalid',
      personName: null,
      teamName: problem,
    });
    expect(run(edited, { kind: 'submitted' }).nameProblem).toBe(problem);
  });

  test('checks the name again as it is edited once a problem is shown', () => {
    const shown = run(team, { kind: 'name-edited', teamName: '' }, { kind: 'submitted' });
    expect(run(shown, { kind: 'name-edited', teamName: 'A' }).nameProblem).toBeNull();
    const rejected = run(team, {
      kind: 'refused',
      refusal: { reason: 'invalid-name' },
    });
    expect(rejected.nameProblem).toBe('rejected');
    expect(run(rejected, { kind: 'name-edited', teamName: 'Acme 2' }).nameProblem).toBeNull();
    expect(run(rejected, { kind: 'name-edited', teamName: '' }).nameProblem).toBe('empty');
  });

  test('creates a personal workspace whatever the team name left behind', () => {
    const away = run(
      team,
      { kind: 'name-edited', teamName: '' },
      { kind: 'submitted' },
      { kind: 'start-chosen', start: 'personal' },
    );
    expect(readCreateSubmission(away)).toMatchObject({ kind: 'ready' });
    expect(run(away, { kind: 'submitted' }).nameProblem).toBe('empty');
  });

  test.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['a'.repeat(ACCOUNT_NAME_MAX_LENGTH + 1), 'too-long'],
    ['Ada\u202ePark', 'unusable'],
  ] as const)('holds back a person named %j and shows %s on submit', (name, problem) => {
    const edited = run(personal, { kind: 'person-name-edited', personName: name });
    expect(edited.personNameProblem).toBeNull();
    expect(readCreateSubmission(edited)).toEqual({
      kind: 'invalid',
      personName: problem,
      teamName: null,
    });
    const shown = run(edited, { kind: 'submitted' });
    expect(shown.personNameProblem).toBe(problem);
    expect(
      run(shown, { kind: 'person-name-edited', personName: 'Ada' }).personNameProblem,
    ).toBeNull();
  });

  test('someone who already has a workspace is asked for details only about a team', () => {
    const member = { ...PERSON, asksAboutPerson: false, personName: '', companyDomain: null };
    const own = initialCreateForm({ ...member, start: 'personal', teamName: 'Acme' });
    expect(hasDetailsStep(own)).toBe(false);
    expect(hasDetailsStep(run(own, { kind: 'start-chosen', start: 'team' }))).toBe(true);
    expect(readCreateSubmission(own)).toMatchObject({
      kind: 'ready',
      personName: null,
      newsletter: false,
    });
    expect(hasDetailsStep(personal)).toBe(true);
  });

  test('submits the trimmed name and the newsletter choice', () => {
    const edited = run(
      personal,
      { kind: 'person-name-edited', personName: ' Ada ' },
      { kind: 'newsletter-switched', on: true },
    );
    expect(readCreateSubmission(edited)).toMatchObject({ personName: 'Ada', newsletter: true });
  });

  test.each(NOT_ABOUT_THE_TEAM)(
    'shows a $reason refusal and clears it on the next submit',
    (failure) => {
      const refused = run(team, { kind: 'refused', refusal: failure });
      expect(refused.failure).toEqual(failure);
      expect(run(refused, { kind: 'submitted' }).failure).toBeNull();
    },
  );

  test('clears the personal workspace refusal once Team is chosen', () => {
    const limit: CreateFailure = { reason: 'personal-workspace-limit' };
    const refused = run(personal, { kind: 'refused', refusal: limit });
    expect(refused.failure).toEqual(limit);
    expect(run(refused, { kind: 'start-chosen', start: 'team' }).failure).toBeNull();
    expect(run(refused, { kind: 'start-chosen', start: 'personal' }).failure).toEqual(limit);
  });

  test.each(NOT_ABOUT_THE_TEAM)(
    'keeps a $reason failure when the workspace type changes',
    (failure) => {
      const refused = run(team, { kind: 'refused', refusal: failure });
      expect(run(refused, { kind: 'start-chosen', start: 'personal' }).failure).toEqual(failure);
      expect(
        run(
          refused,
          { kind: 'start-chosen', start: 'personal' },
          { kind: 'start-chosen', start: 'team' },
        ).failure,
      ).toEqual(failure);
    },
  );
});
