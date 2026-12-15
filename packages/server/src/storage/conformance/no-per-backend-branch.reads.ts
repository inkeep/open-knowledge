export const EXPECTATIONS_URL = new URL('./expectations', import.meta.url);
const OK_ROOT_URL = new URL('../../../../../', import.meta.url);

export const ROUND_READS = {
  test: './no-per-backend-branch.test.ts',
  reads: 'source files under the roots this scanner enumerates as text',
  include: [`${EXPECTATIONS_URL.href.slice(OK_ROOT_URL.href.length)}/*.ts`],
};
