import { describe, expect, it } from 'vitest';
import {
  findSetRetiredEnvVars,
  RETIRED_CONFIG_ENV_VARS,
  RETIRED_DESKTOP_ENV_VARS,
  retiredEnvVarMessage,
} from './retired-env-vars.ts';

describe('retired OK_* env vars', () => {
  it('covers exactly the 11 documented renames, each with its OPENKNOWLEDGE_ replacement', () => {
    const expected = [
      ['OK_BRIDGE_TOLERANCE_TELEMETRY', 'OPENKNOWLEDGE_BRIDGE_TOLERANCE_TELEMETRY'],
      ['OK_BUG_REPORT_INTAKE_URL', 'OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL'],
      ['OK_CHANNEL', 'OPENKNOWLEDGE_CHANNEL'],
      ['OK_DESKTOP_TERMINAL', 'OPENKNOWLEDGE_DESKTOP_TERMINAL'],
      ['OK_FEEDBACK_INTAKE_ORIGIN', 'OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN'],
      ['OK_HOSTED_AGENT', 'OPENKNOWLEDGE_HOSTED_AGENT'],
      ['OK_LANG', 'OPENKNOWLEDGE_LANG'],
      ['OK_LOG_LEVEL', 'OPENKNOWLEDGE_LOG_LEVEL'],
      ['OK_RECLAIM_DISABLE', 'OPENKNOWLEDGE_RECLAIM_DISABLE'],
      ['OK_SHOWALL_MAX_ENTRIES', 'OPENKNOWLEDGE_SHOWALL_MAX_ENTRIES'],
      ['OK_UPDATER_FEED_URL', 'OPENKNOWLEDGE_UPDATER_FEED_URL'],
    ];
    const actual = [...RETIRED_CONFIG_ENV_VARS, ...RETIRED_DESKTOP_ENV_VARS].flatMap(
      (retiredVar) =>
        retiredVar.kind === 'renamed' ? [`${retiredVar.retired}=${retiredVar.replacement}`] : [],
    );
    expect([...new Set(actual)].sort()).toEqual(expected.map(([r, n]) => `${r}=${n}`).sort());
  });

  it('retires both MCP auto-start names as removed, not renamed', () => {
    expect(
      RETIRED_CONFIG_ENV_VARS.filter(({ kind }) => kind === 'removed').map(
        ({ retired }) => retired,
      ),
    ).toEqual(['OK_MCP_AUTOSTART', 'OPENKNOWLEDGE_MCP_AUTOSTART']);
  });

  it('warns in the desktop app for every documented name the app or its server reads', () => {
    expect(RETIRED_DESKTOP_ENV_VARS.map(({ retired }) => retired).sort()).toEqual([
      'OK_BRIDGE_TOLERANCE_TELEMETRY',
      'OK_BUG_REPORT_INTAKE_URL',
      'OK_CHANNEL',
      'OK_FEEDBACK_INTAKE_ORIGIN',
      'OK_LANG',
      'OK_LOG_LEVEL',
      'OK_RECLAIM_DISABLE',
      'OK_SHOWALL_MAX_ENTRIES',
      'OK_UPDATER_FEED_URL',
    ]);
  });

  it('finds only the retired names that hold a value', () => {
    expect(
      findSetRetiredEnvVars(
        { OK_RECLAIM_DISABLE: '1', OK_UPDATER_FEED_URL: '  ', OPENKNOWLEDGE_LANG: 'fr' },
        RETIRED_DESKTOP_ENV_VARS,
      ),
    ).toEqual([
      {
        kind: 'renamed',
        retired: 'OK_RECLAIM_DISABLE',
        replacement: 'OPENKNOWLEDGE_RECLAIM_DISABLE',
      },
    ]);
  });

  it('finds the current MCP auto-start name once it holds a value', () => {
    expect(
      findSetRetiredEnvVars({ OPENKNOWLEDGE_MCP_AUTOSTART: '0' }, RETIRED_CONFIG_ENV_VARS).map(
        retiredEnvVarMessage,
      ),
    ).toEqual([
      'OPENKNOWLEDGE_MCP_AUTOSTART was removed and is no longer read. Brains start when a tool needs them.',
    ]);
  });

  it('names the replacement in the message', () => {
    expect(
      retiredEnvVarMessage({
        kind: 'renamed',
        retired: 'OK_LANG',
        replacement: 'OPENKNOWLEDGE_LANG',
      }),
    ).toBe('OK_LANG is no longer read. Set OPENKNOWLEDGE_LANG instead.');
  });
});
