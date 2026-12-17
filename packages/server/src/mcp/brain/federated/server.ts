import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { currentMcpServerName } from '../../../constants.ts';
import { brainsTool, localBrainsTool } from '../definitions/brains.ts';
import { brainToolDefinitions, cloudMcpToolDefinitions } from '../definitions.ts';
import { registerFederatedApiTools, runGeneratedTool } from '../generated/binding/cloud-api.ts';
import {
  isAccountApiTool,
  isFileApiTool,
  joinedSelectionToolRefusal,
} from '../generated/definitions.ts';
import { chosenExtra, cloudMcpTool, requiredGeneratedTool } from '../generated/tools/assemble.ts';
import { admitRawArguments } from '../shared/admission.ts';
import { withPageGuidance } from '../shared/page-guidance.ts';
import { CLOUD_MCP_INSTRUCTIONS, cloudMcpServerInfo } from '../shared/protocol.ts';
import { requestClientInfo, requestSignal } from '../shared/run.ts';
import { type SkillsHintRequest, skillsHintRequestOf } from '../shared/skills-hint.ts';
import { acceptingNewOutputValues } from './accepting-new-output-values.ts';
import { observeToolCalls } from './agent-access-diagnostics.ts';
import { fillRelayedBrainAnswer } from './answers.ts';
import { dispatchFederatedTool, isReadOnlyTool } from './dispatch.ts';
import { runFileMedia } from './file-media.ts';
import { brainIndexToolList } from './relay-tool-list.ts';
import type {
  FederatedBrain,
  FederatedBrains,
  FederatedClient,
  FederatedServeOptions,
} from './types.ts';

async function skillsHintFor(
  projects: FederatedBrains,
  brain: FederatedBrain,
  context: ServerContext,
  options: FederatedServeOptions,
): Promise<SkillsHintRequest> {
  if (options.skillsHints === false) return { kind: 'omit', reason: 'in-app' };
  const requested = skillsHintRequestOf(context.mcpReq._meta) ??
    options.unmarkedSkillsHint ?? { kind: 'attach' };
  if (requested.kind === 'omit') return requested;
  return (await projects.folderBound?.(brain).catch(() => true))
    ? { kind: 'omit', reason: 'folder-bound' }
    : requested;
}

export function buildFederatedMcpServer(
  version: string,
  projects: FederatedBrains,
  signal: AbortSignal,
  options: FederatedServeOptions = {},
  handshakeClient?: FederatedClient,
): McpServer {
  const mcp = acceptingNewOutputValues(
    admitRawArguments(
      new McpServer(cloudMcpServerInfo(currentMcpServerName(), version), {
        capabilities: { tools: { listChanged: options.listChanged === true } },
        ...(options.instructions
          ? { instructions: options.instructions }
          : options.cloudHosted
            ? { instructions: CLOUD_MCP_INSTRUCTIONS }
            : {}),
      }),
    ),
  );
  const clientOf = (context: ServerContext) => requestClientInfo(context, mcp) ?? handshakeClient;
  const brains = options.cloudHosted ? cloudMcpTool(brainsTool.name) : localBrainsTool();
  mcp.registerTool(
    brains.name,
    brains.config,
    async (args: Record<string, unknown>, context: ServerContext) => {
      const result = await runGeneratedTool(brains, args, {
        projects,
        signal: requestSignal(context, signal),
        relay: options.relay,
        client: clientOf(context),
        ...(options.identity === undefined ? {} : { identity: options.identity }),
      });
      return options.cloudHosted && chosenExtra(brains, args)?.op === 'list'
        ? withPageGuidance(result)
        : result;
    },
  );
  const definitions = options.cloudHosted ? cloudMcpToolDefinitions() : brainToolDefinitions();
  const device = options.cloudHosted ? undefined : options.deviceSettings;
  for (const definition of definitions) {
    const { name, config } =
      device && definition.name === 'settings' ? device.definition : definition;
    if (name === 'brains') continue;
    mcp.registerTool(
      name,
      config,
      async (args: Record<string, unknown>, context: ServerContext) => {
        const refused = joinedSelectionToolRefusal(name, args);
        if (refused) return refused;
        const callSignal = requestSignal(context, signal);
        const relayed = await options.relay?.call({
          tool: name,
          arguments: args,
          client: clientOf(context),
          readOnly: isReadOnlyTool(name, args),
          ...(options.skillsHints === false
            ? { skillsHint: { kind: 'omit', reason: 'in-app' } as const }
            : (() => {
                const hint = skillsHintRequestOf(context.mcpReq._meta);
                return hint ? { skillsHint: hint } : {};
              })()),
          signal: callSignal,
        });
        if (relayed) return fillRelayedBrainAnswer(name, relayed, args, options.relay);
        const answer = (owned: FederatedBrains) => {
          if (device && name === 'settings' && device.handles(args)) return device.answer(args);
          if (name === 'read_asset' && isFileApiTool(name, args))
            return runFileMedia(args, owned, callSignal);
          if (owned.callApi && isAccountApiTool(name, args))
            return runGeneratedTool(requiredGeneratedTool(name), args, {
              projects: owned,
              signal: callSignal,
            });
          return dispatchFederatedTool(
            owned,
            {
              tool: name,
              arguments: args,
              client: clientOf(context),
              identity: options.identity,
              signal: callSignal,
            },
            (brain) => skillsHintFor(owned, brain, context, options),
          );
        };
        return options.relay?.withFallback ? options.relay.withFallback(answer) : answer(projects);
      },
    );
  }
  registerFederatedApiTools(mcp, projects, signal, options.relay, options.cloudHosted, clientOf);
  options.relay?.attach?.({
    toolListChanged: () => mcp.sendToolListChanged(),
    onInitialized: (listener) => {
      mcp.server.oninitialized = () =>
        // oxlint-disable-next-line typescript/no-deprecated -- a stdio pipe learns its client's name from the legacy initialize handshake, which has no per-request envelope.
        listener(mcp.server.getClientVersion());
    },
  });
  const served = brainIndexToolList(mcp, options);
  return options.route ? observeToolCalls(served, options.route) : served;
}
