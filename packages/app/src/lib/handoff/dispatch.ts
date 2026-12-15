import {
  buildClaudeUrl,
  buildCodexUrl,
  buildCursorUrl,
  type HandoffOutcome,
  type HandoffPayload,
} from '@inkeep/openknowledge-core/handoff';
import type { LocalApiInputs } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { connectLocalApi } from '@/lib/local-api-client';
import { openExternal } from './open-external';

type HandoffRequest = LocalApiInputs['agents']['handOff'];

async function postHandoff(request: HandoffRequest): Promise<HandoffOutcome> {
  try {
    const api = await connectLocalApi({ validation: 'full' });
    if (api === undefined) {
      if (getCloudBrain() !== null) return openExternal(request.url);
      return { ok: false, reason: 'dispatch-error', detail: 'no local server to hand off through' };
    }
    await api.agents.handOff(request);
    return { ok: true };
  } catch (err) {
    const { source, code, status, defined } = classifyPublicApiError(err);
    if (source === 'api' && code === 'NOT_FOUND' && defined)
      return {
        ok: false,
        reason: 'not-installed',
        detail: `handoff to ${request.target} returned 404`,
      };
    if (status !== undefined)
      return { ok: false, reason: 'dispatch-error', detail: `handoff returned ${status}` };
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'dispatch-error', detail };
  }
}

export async function dispatchHandoff(payload: HandoffPayload): Promise<HandoffOutcome> {
  switch (payload.target) {
    case 'claude-code':
      return postHandoff({
        target: 'claude-code',
        url: buildClaudeUrl(payload),
      });
    case 'codex':
      return postHandoff({
        target: 'codex',
        url: buildCodexUrl(payload),
      });
    case 'cursor':
      return postHandoff({
        target: 'cursor',
        url: buildCursorUrl(payload),
        workspacePath: payload.projectDir,
      });
    case 'copilot':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'copilot is terminal-only; launch via requestTerminalLaunch',
      };
    case 'opencode':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'opencode is terminal-only; launch via requestTerminalLaunch',
      };
    case 'pi':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'pi is terminal-only; launch via requestTerminalLaunch',
      };
    case 'antigravity':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'antigravity is terminal-only; launch via requestTerminalLaunch',
      };
    case 'openclaw':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'openclaw is terminal-only; launch via requestTerminalLaunch',
      };
    case 'hermes':
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: 'hermes is terminal-only; launch via requestTerminalLaunch',
      };
    default: {
      const _exhaustive: never = payload.target;
      return {
        ok: false,
        reason: 'invalid-payload',
        detail: `unknown target: ${String(_exhaustive)}`,
      };
    }
  }
}
