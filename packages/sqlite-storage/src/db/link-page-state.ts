export const LINK_PAGE_STATE = { unmirrored: 0, indexed: 1, linksOverLimit: 2 } as const;

export type LinkPageState = (typeof LINK_PAGE_STATE)[keyof typeof LINK_PAGE_STATE];
