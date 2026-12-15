import { brainAccessCause } from '@inkeep/openknowledge-core/public-api/action-refusal';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import { ORPCError } from '@orpc/server';
import type { BrainPermissionAccess } from './brain-action-authority.ts';

export function publicActionRefusalError(
  error: BrainActionDeniedError,
  options: Parameters<typeof brainAccessCause>[1] = {},
) {
  const { code, message, data } = brainAccessCause(error, options);
  return new ORPCError(code, { message, data, cause: error });
}

export async function publicBrainHandle<T extends { readonly assertCurrent: () => void }>(
  acquire: () => Promise<T>,
  options: { principalRead?: boolean } = {},
): Promise<T> {
  try {
    const handle = await acquire();
    return {
      ...handle,
      assertCurrent() {
        try {
          handle.assertCurrent();
        } catch (error) {
          if (error instanceof BrainActionDeniedError)
            throw publicActionRefusalError(error, options);
          throw error;
        }
      },
    };
  } catch (error) {
    if (error instanceof BrainActionDeniedError) throw publicActionRefusalError(error, options);
    throw error;
  }
}

export function publicBrainActions(access: BrainPermissionAccess): BrainPermissionAccess {
  return { require: (permission) => publicBrainHandle(() => access.require(permission)) };
}
