import type { PublicApiProcedure } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { FederatedBrains, FederatedClient, FederatedRelay } from '../../federated/types.ts';
import type { ForwardedAgentIdentity } from '../binding/types.ts';

export interface HandWrittenContext {
  readonly projects: FederatedBrains;
  readonly signal: AbortSignal;
  readonly relay?: FederatedRelay;
  readonly client?: FederatedClient;
  readonly identity?: ForwardedAgentIdentity;
}

type HandWrittenOpBody = {
  readonly op: string;
  readonly branch: z.ZodObject;
  readonly cloudBranch?: z.ZodObject;
  readonly output: z.ZodType;
} & (
  | {
      readonly standsFor: string;
      readonly effect?: never;
      readonly openWorld?: never;
      readonly localOnly?: never;
    }
  | {
      readonly standsFor?: never;
      readonly effect: PublicApiProcedure['meta']['effect'];
      readonly openWorld?: true;
      readonly localOnly?: { readonly toolDescription?: string };
    }
);

export type HandWrittenRunner = (
  args: Record<string, unknown>,
  context: HandWrittenContext,
) => Promise<CallToolResult>;

export type RunHandWrittenOp = HandWrittenOpBody & {
  readonly bind: (
    runners: Readonly<Record<'list' | 'createLocal' | 'folderSync' | 'delete', HandWrittenRunner>>,
  ) => HandWrittenRunner;
};

export type DoorHandWrittenOp = HandWrittenOpBody & { readonly bind?: never };

export type HandWrittenOp = RunHandWrittenOp | DoorHandWrittenOp;
