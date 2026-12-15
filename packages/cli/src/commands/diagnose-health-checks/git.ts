import { detectGit, type GitDetection } from '@inkeep/openknowledge-server';
import type { CheckDefinition, CheckResult } from './types.ts';

interface GitCheckDeps {
  detect?: () => GitDetection;
}

type GitProbe = Extract<GitDetection, { ok: false }>['probe'];

function summarizeUndetectedGit({ path, fallback }: GitProbe): string {
  if (path === 'timeout' || fallback === 'timeout') return 'git probe timed out';
  if (path === 'enoent' && fallback === null) return 'git not found';
  return 'git found but not usable';
}

export function makeGitCheck(deps: GitCheckDeps = {}): CheckDefinition {
  const detect = deps.detect ?? detectGit;
  return {
    name: 'git',
    run: async (): Promise<CheckResult> => {
      const detected = detect();
      if (detected.ok) {
        return {
          name: 'git',
          status: 'pass',
          summary: `git ${detected.version} (${detected.source} — ${detected.resolvedPath})`,
        };
      }
      const { path, fallback } = detected.probe;
      return {
        name: 'git',
        status: 'pass',
        summary: summarizeUndetectedGit(detected.probe),
        detail: `PATH: ${path}; fallback: ${fallback ?? 'none'}`,
      };
    },
  };
}
