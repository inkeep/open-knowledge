import type { Clients, ThisComputerClients } from './clients';

// precedent #project-scope-as-one-unit app-wide: the page's one clients interface, installed at start for the page's life.
let installed: Clients | null = null;

export function installClients(clients: Clients): void {
  installed = clients;
}

export function clients(): Clients {
  if (installed === null) throw new Error('This page has no clients interface installed.');
  return installed;
}

export function thisComputerClients(): ThisComputerClients | null {
  return installed?.thisComputer ?? null;
}
