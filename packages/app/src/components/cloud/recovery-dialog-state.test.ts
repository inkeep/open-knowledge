import { describe, expect, it } from 'vitest';
import {
  type BrainNavigation,
  type RecoveryDialogView,
  recoveryDialogView,
} from './recovery-dialog-state';

const live: BrainNavigation = {
  accountChanged: false,
  saving: false,
  saved: false,
  presented: false,
  loginUrl: null,
};
const login = 'https://cloud.example.test/login?next=%2Facme%2Froadmap%2F';

describe('recoveryDialogView', () => {
  it.each([
    { case: 'a live session', navigation: live, slowSave: false, kind: 'hidden' },
    {
      case: 'a quick save',
      navigation: { ...live, saving: true },
      slowSave: false,
      kind: 'blocking',
    },
    { case: 'a slow save', navigation: { ...live, saving: true }, slowSave: true, kind: 'saving' },
    {
      case: 'a saved page that is leaving',
      navigation: { ...live, saving: true, saved: true },
      slowSave: true,
      kind: 'finishing',
    },
    {
      case: 'a save that finished before the dialog was due',
      navigation: { ...live, saving: true, saved: true },
      slowSave: false,
      kind: 'blocking',
    },
    {
      case: 'a save another surface presents',
      navigation: { ...live, saving: true, presented: true },
      slowSave: true,
      kind: 'hidden',
    },
    {
      case: 'an ended session whose save failed',
      navigation: { ...live, loginUrl: login },
      slowSave: false,
      kind: 'save-failed',
    },
    {
      case: 'an ended session whose saved page was kept from leaving for sign-in',
      navigation: { ...live, saved: true, loginUrl: login },
      slowSave: false,
      kind: 'sign-in',
    },
    {
      case: 'a retried login while it saves',
      navigation: { ...live, saving: true, loginUrl: login },
      slowSave: false,
      kind: 'saving',
    },
    {
      case: 'another account answering',
      navigation: { ...live, accountChanged: true },
      slowSave: false,
      kind: 'account-changed',
    },
    {
      case: 'another account answering while it saves',
      navigation: { ...live, accountChanged: true, saving: true },
      slowSave: false,
      kind: 'saving',
    },
    {
      case: 'another account answering after the save failed',
      navigation: { ...live, accountChanged: true, loginUrl: login },
      slowSave: false,
      kind: 'save-failed',
    },
    {
      case: 'another account answering while another surface presents',
      navigation: { ...live, accountChanged: true, presented: true },
      slowSave: false,
      kind: 'account-changed',
    },
  ] satisfies readonly {
    case: string;
    navigation: BrainNavigation;
    slowSave: boolean;
    kind: RecoveryDialogView['kind'];
  }[])('$case shows $kind', ({ navigation, slowSave, kind }) => {
    expect(recoveryDialogView({ navigation, slowSave, accountOnSyncDot: false })).toEqual({ kind });
  });

  it.each([
    {
      case: 'a signed-out page kept from leaving for sign-in',
      navigation: { ...live, saved: true, loginUrl: login },
      slowSave: false,
      kind: 'hidden',
    },
    {
      case: 'an ended session whose save failed, which its save notice reports',
      navigation: { ...live, loginUrl: login },
      slowSave: false,
      kind: 'hidden',
    },
    {
      case: 'a live session',
      navigation: live,
      slowSave: false,
      kind: 'hidden',
    },
    {
      case: 'another account answering',
      navigation: { ...live, accountChanged: true },
      slowSave: false,
      kind: 'hidden',
    },
    {
      case: 'another account answering while it saves',
      navigation: { ...live, accountChanged: true, saving: true },
      slowSave: false,
      kind: 'saving',
    },
    {
      case: 'a slow save',
      navigation: { ...live, saving: true },
      slowSave: true,
      kind: 'saving',
    },
  ] satisfies readonly {
    case: string;
    navigation: BrainNavigation;
    slowSave: boolean;
    kind: RecoveryDialogView['kind'];
  }[])(
    '$case, with a sync dot showing account problems, shows $kind',
    ({ navigation, slowSave, kind }) => {
      expect(recoveryDialogView({ navigation, slowSave, accountOnSyncDot: true })).toEqual({
        kind,
      });
    },
  );
});
