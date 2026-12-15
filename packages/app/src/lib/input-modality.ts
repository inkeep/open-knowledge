type InputModality = 'keyboard' | 'pointer' | 'touch';

// precedent #project-scope-as-one-unit app-wide: the last input device belongs to the page, not to a brain
let inputModality: InputModality = 'pointer';
// precedent #project-scope-as-one-unit app-wide: one set of document listeners per page
let inputModalityTracked = false;

export function trackInputModality(): void {
  if (inputModalityTracked) return;
  inputModalityTracked = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      inputModality = event.pointerType === 'touch' ? 'touch' : 'pointer';
    },
    true,
  );
  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      if (event.movementX !== 0 || event.movementY !== 0) inputModality = 'pointer';
    },
    true,
  );
  document.addEventListener(
    'keydown',
    () => {
      inputModality = 'keyboard';
    },
    true,
  );
}

export function lastInputWasTouch(): boolean {
  return inputModality === 'touch';
}
