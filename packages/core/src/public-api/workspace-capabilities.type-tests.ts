import { expectTypeOf } from 'vitest';
import type { WorkspaceRefusedMeasureId } from './usage-measures.ts';
import type { WorkspaceLimit } from './workspace-capabilities.ts';

expectTypeOf<WorkspaceLimit>().toEqualTypeOf<WorkspaceRefusedMeasureId>();
