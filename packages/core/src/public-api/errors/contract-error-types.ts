import {
  type AnyContractRouter,
  type ErrorMap,
  type ErrorMapItem,
  ProcedureContract,
} from '@orpc/contract';
import { isCauseCode } from './causes/index.ts';
import { withTypeField } from './type-field.ts';

export function withErrorTypes<T extends AnyContractRouter>(router: T): T {
  if (router instanceof ProcedureContract) {
    const definition = router['~orpc'];
    const declared: ErrorMap = definition.errorMap;
    const errorMap: ErrorMap = {};
    for (const [code, config] of Object.entries(declared) as [string, ErrorMapItem | undefined][])
      errorMap[code] =
        config?.data === undefined || isCauseCode(code)
          ? config
          : { ...config, data: withTypeField(config.data) };
    return Reflect.construct(router.constructor, [{ ...definition, errorMap }]) as T;
  }
  return Object.fromEntries(
    Object.entries(router).map(([key, child]) => [key, withErrorTypes(child)]),
  ) as T;
}
