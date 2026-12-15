function rejectRead(): Promise<never> {
  return Promise.reject(
    new DOMException('The requested file could not be read', 'NotReadableError'),
  );
}

export function unreadableFile(name: string): File {
  const file = new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
  const unreadableSlice = new Blob([new Uint8Array([1])]);
  Object.defineProperty(unreadableSlice, 'arrayBuffer', { value: rejectRead });
  Object.defineProperty(file, 'arrayBuffer', { value: rejectRead });
  Object.defineProperty(file, 'slice', { value: () => unreadableSlice });
  return file;
}
