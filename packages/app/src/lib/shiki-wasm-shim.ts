export default function loadOnigurumaWasm(): never {
  throw new Error(
    'The oniguruma wasm is not bundled: @pierre/diffs runs on the JavaScript regex engine here.',
  );
}
