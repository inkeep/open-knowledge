export const EXEC_SEARCH_LITERALS = ['all', 'some', 'none'] as const;
export type ExecSearchLiteral = (typeof EXEC_SEARCH_LITERALS)[number];
