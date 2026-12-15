import type { DoorHandWrittenOp, RunHandWrittenOp } from '../extras/types.ts';
import type { ToolRow } from './registry.ts';

declare const base: Omit<ToolRow, 'extras' | 'door'>;
declare const door: NonNullable<ToolRow['door']>;
declare const runOp: RunHandWrittenOp;
declare const doorOp: DoorHandWrittenOp;
declare function acceptRow(row: ToolRow): void;

acceptRow({ ...base, extras: [runOp] });
acceptRow({ ...base, extras: [runOp, doorOp], door });

// @ts-expect-error: an extra without a runner needs a door on its row to claim it
acceptRow({ ...base, extras: [doorOp] });

// @ts-expect-error: an extra without a runner needs a door on its row to claim it
acceptRow({ ...base, extras: [runOp, doorOp] });

// @ts-expect-error: a row's name must be a tool in TOOL_CATALOG, or no operation reaches it
acceptRow({ ...base, name: 'not_a_prefix_tool', extras: [runOp] });
