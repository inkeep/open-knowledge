import { describe, expect, test } from 'vitest';
import {
  brainAliasBase,
  emailCompanyLabel,
  isEducationDomain,
  isReservedWorkspaceAlias,
  isUnclaimableWorkspaceAlias,
  teamWorkspaceAliasBase,
} from './alias-schema.ts';

describe('emailCompanyLabel', () => {
  test.each([
    ['sarah@example.com', 'example'],
    ['ana@research.acme.io', 'acme'],
    ['li@example.co.uk', 'example'],
    ['zoë@Café.fr', 'cafe'],
  ])('names the company of %s', (email, label) => {
    expect(emailCompanyLabel(email)).toBe(label);
  });

  test.each(['sarah@gmail.com', 'a.b@outlook.com', 'x@mail.yahoo.co.uk'])(
    'has no company for the consumer address %s',
    (email) => {
      expect(emailCompanyLabel(email)).toBeNull();
    },
  );
});

describe('isEducationDomain', () => {
  test.each([
    ['stanford.edu', true],
    ['CS.Stanford.EDU', true],
    ['ox.ac.uk', true],
    ['unsw.edu.au', true],
    ['u-tokyo.ac.jp', true],
    ['district.k12.ca.us', true],
    ['school.sch.uk', true],
    ['inkeep.com', false],
    ['research.acme.io', false],
    ['example.co.uk', false],
    ['education.com', false],
    ['ethz.ch', false],
  ])('classifies %s as a school domain: %s', (domain, school) => {
    expect(isEducationDomain(domain)).toBe(school);
  });
});

describe('teamWorkspaceAliasBase', () => {
  test.each([
    ['Acme Research', 'acme-research'],
    ["Sarah's Team", 'sarahs-team'],
    ['Sarah’s Team', 'sarahs-team'],
    ['Sarah‘s Team', 'sarahs-team'],
    ['Sarahʼs Team', 'sarahs-team'],
    ['Café  Équipe', 'cafe-equipe'],
    ['a\u20d7b', 'ab'],
    ['!!!', 'workspace'],
    [`${'x'.repeat(62)} y`, 'x'.repeat(62)],
  ])('derives the alias base of %j', (name, alias) => {
    expect(teamWorkspaceAliasBase(name)).toBe(alias);
  });
});

describe('brainAliasBase', () => {
  test.each([
    ['Team Wiki', 'team-wiki'],
    ['  Café  Notes!! ', 'cafe-notes'],
    ["Andrew's Notes", 'andrews-notes'],
    ['日本語', 'brain'],
    ['!!!', 'brain'],
    ['a'.repeat(80), 'a'.repeat(63)],
  ])('derives the alias base of %j', (name, alias) => {
    expect(brainAliasBase(name)).toBe(alias);
  });
});

describe('isReservedWorkspaceAlias', () => {
  test.each(['login', 'health', 'settings', 'cdn-cgi', 'a', 'ok', '42'])('reserves %s', (alias) => {
    expect(isReservedWorkspaceAlias(alias)).toBe(true);
  });

  test.each(['acme', 'inkeep', 'a-2', 'ok-2', 'abc', 'health-team'])('leaves %s open', (alias) => {
    expect(isReservedWorkspaceAlias(alias)).toBe(false);
  });
});

describe('isUnclaimableWorkspaceAlias', () => {
  test.each(['v10', 'v100', 'v2026', 'v01', 'authorize', 'token'])(
    'keeps %s from new workspaces while a workspace holding it still routes',
    (alias) => {
      expect(isUnclaimableWorkspaceAlias(alias)).toBe(true);
      expect(isReservedWorkspaceAlias(alias)).toBe(false);
    },
  );

  test.each(['v1', 'v2', 'login', 'ab'])(
    'keeps the reserved name %s from new workspaces',
    (alias) => {
      expect(isUnclaimableWorkspaceAlias(alias)).toBe(true);
    },
  );

  test.each(['v10-2', 'vault', 'v1a', 'dev10', 'acme', 'tokens', 'authorized'])(
    'leaves %s open',
    (alias) => {
      expect(isUnclaimableWorkspaceAlias(alias)).toBe(false);
    },
  );
});
