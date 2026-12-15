import { type ComponentType, createContext } from 'react';

export interface ManagePeopleLinkProps {
  readonly onOpen: () => void;
}

export const ManagePeopleLinkContext = createContext<ComponentType<ManagePeopleLinkProps> | null>(
  null,
);
