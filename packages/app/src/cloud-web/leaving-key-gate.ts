type KeyGate = (event: KeyboardEvent) => boolean;

// precedent #project-scope-as-one-unit app-wide: the shell's own gate, set only while the router leaves a project.
let blocksKeysFrom: KeyGate | null = null;

export function setLeavingKeyGate(gate: KeyGate | null): void {
  blocksKeysFrom = gate;
}

export function installLeavingKeyGate(): void {
  window.addEventListener(
    'keydown',
    (event) => {
      if (blocksKeysFrom?.(event) === true) event.stopImmediatePropagation();
    },
    true,
  );
}
