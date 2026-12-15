import { mergedEnv, withLoginShellPathEnv } from '../../launch.ts';
import { getSharedLoginShellPathProvider } from '../../login-shell-path.ts';
import { codexCandidates } from '../../model-discovery/candidates.ts';
import { withCodexContextWindow } from '../../model-discovery/codex-context.ts';
import { probeCodexCatalog } from '../../model-discovery/codex-probe.ts';
import type { AgentCapabilities, AgentCapabilityDeps, AgentModelCatalog } from './types.ts';

async function codexModelCatalog(deps: AgentCapabilityDeps): Promise<AgentModelCatalog> {
  if (deps.acpHarnessAvailability !== undefined) {
    const availability = await deps.acpHarnessAvailability();
    if (availability.codex?.availability !== 'present') return { reason: 'unavailable' };
  }
  const spawnEnv = mergedEnv();
  let probe = await probeCodexCatalog('codex', spawnEnv);
  if (probe.outcome === 'not-found') {
    const loginShellPath = await getSharedLoginShellPathProvider(deps.log)();
    if (loginShellPath !== null) {
      probe = await probeCodexCatalog('codex', withLoginShellPathEnv(spawnEnv, loginShellPath));
    }
  }
  if (probe.outcome !== 'ok') {
    deps.log.warn({ outcome: probe.outcome }, '[acp-models] codex catalog probe failed');
    return { reason: 'unavailable' };
  }
  if (probe.models.length === 0) return { reason: 'unavailable' };
  const fingerprint = {
    harness: 'codex',
    cliVersion: null,
    adapterVersion: null,
    endpoint: null,
    account: null,
  };
  return {
    reason: null,
    candidates: codexCandidates(probe.models, fingerprint, Date.now()).map((c) => ({
      value: c.value,
      label: c.label,
      description: c.description,
      group: c.group,
      contextChoices: [...c.contextChoices],
      context: c.context,
      selectability: c.selectability,
      setPhase: c.setPhase,
    })),
  };
}

export const codexCapabilities: AgentCapabilities = {
  modelCatalog: codexModelCatalog,
  contextWindowLaunchEnv: withCodexContextWindow,
};
