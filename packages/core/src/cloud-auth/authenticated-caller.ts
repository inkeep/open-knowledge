import { z } from 'zod';
import { MCP_CLIENT_NAME_MAX_CODE_UNITS } from '../public-api/agent-headers.ts';

export const AuthenticatedCallerSchema = z
  .strictObject({
    subject: z.string().min(1),
    ownerId: z.string().min(1),
    credentialId: z.string().min(1),
    expiresAt: z.number().positive(),
    client: z
      .object({
        id: z.string().min(1),
        scopes: z.array(z.string()).readonly(),
        tokenIssuedAt: z.number().nonnegative(),
        tokenExpiresAt: z.number().positive(),
        signIn: z.object({ sessionId: z.string().min(1), resource: z.url() }).optional(),
        via: z.literal('cloud_mcp').optional(),
        mcpClientName: z.string().min(1).max(MCP_CLIENT_NAME_MAX_CODE_UNITS).optional(),
      })
      .readonly(),
  })
  .readonly();

export type AuthenticatedCaller = z.infer<typeof AuthenticatedCallerSchema>;
