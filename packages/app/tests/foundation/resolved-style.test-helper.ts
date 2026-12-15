export function resolvedStyle(property: string, value: string): string {
  const probe = document.createElement('span');
  probe.style.setProperty(property, value);
  document.body.appendChild(probe);
  try {
    return getComputedStyle(probe).getPropertyValue(property);
  } finally {
    probe.remove();
  }
}
