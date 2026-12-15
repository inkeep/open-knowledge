import type { OpenAPIV3_1 } from '@orpc/openapi';
import type { z } from 'zod';

type RouteMethod = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';

export interface ReferenceConfig {
  readonly $ref: string;
}

interface MediaTypeConfig {
  readonly schema: z.ZodType | ReferenceConfig;
}

export interface RequestBodyConfig {
  readonly description?: string;
  readonly required?: boolean;
  readonly content: Readonly<Record<string, { readonly schema: z.ZodType }>>;
}

type ParameterGroupConfig = z.ZodObject<z.core.$ZodShape, z.core.$ZodObjectConfig>;

export interface RequestConfig {
  readonly params?: ParameterGroupConfig;
  readonly query?: ParameterGroupConfig;
  readonly headers?: ParameterGroupConfig;
  readonly body?: RequestBodyConfig;
}

export interface ResponseConfig {
  readonly description: string;
  readonly headers?: Readonly<Record<string, OpenAPIV3_1.HeaderObject>>;
  readonly content?: Readonly<Record<string, MediaTypeConfig>>;
}

export type SecurityRequirementConfig = Readonly<Record<string, readonly string[]>>;

export interface RouteConfig {
  readonly method: RouteMethod;
  readonly path: string;
  readonly operationId?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  readonly security?: readonly SecurityRequirementConfig[];
  readonly request?: RequestConfig;
  readonly responses: Readonly<Record<string, ResponseConfig | ReferenceConfig>>;
}

export function honoPath(path: string): string {
  return path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1');
}
