import { createContext, type RefObject } from 'react';

export const InboxHeadingContext = createContext<RefObject<HTMLHeadingElement | null>>({
  current: null,
});
