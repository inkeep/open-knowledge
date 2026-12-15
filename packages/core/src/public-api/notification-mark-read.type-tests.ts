import { expectTypeOf } from 'vitest';
import type { PublicApiClient, PublicApiInputs } from './client.ts';

type MarkReadInput = PublicApiInputs['me']['notifications']['markRead'];
type MarkReadClientInput = Parameters<PublicApiClient['me']['notifications']['markRead']>[0];

expectTypeOf<MarkReadClientInput>().toEqualTypeOf<MarkReadInput>();

expectTypeOf<{ kind: 'notifications'; notificationIds: string[] }>().toExtend<MarkReadInput>();
expectTypeOf<{ kind: 'thread'; threadId: string; brainId: string }>().toExtend<MarkReadInput>();
expectTypeOf<{ kind: 'workspace'; workspaceId: string }>().toExtend<MarkReadInput>();

expectTypeOf<{ notificationIds: string[] }>().not.toExtend<MarkReadInput>();
expectTypeOf<{ threadId: string; brainId: string }>().not.toExtend<MarkReadInput>();
expectTypeOf<{ workspaceId: string }>().not.toExtend<MarkReadInput>();
expectTypeOf<{ kind: 'thread'; threadId: string }>().not.toExtend<MarkReadInput>();
expectTypeOf<{ kind: 'thread'; brainId: string }>().not.toExtend<MarkReadInput>();
expectTypeOf<{ kind: 'notifications'; workspaceId: string }>().not.toExtend<MarkReadInput>();
expectTypeOf<{
  kind: 'workspace';
  threadId: string;
  brainId: string;
}>().not.toExtend<MarkReadInput>();
expectTypeOf<{
  kind: 'notifications';
  notificationIds: string[];
  workspaceId: string;
}>().not.toExtend<MarkReadInput>();
expectTypeOf<{
  kind: 'thread';
  threadId: string;
  brainId: string;
  workspaceId: string;
}>().not.toExtend<MarkReadInput>();
expectTypeOf<{
  kind: 'workspace';
  workspaceId: string;
  brainId: string;
}>().not.toExtend<MarkReadInput>();
