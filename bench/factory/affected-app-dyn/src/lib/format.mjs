// Formats item names for display.
export function formatName(name) {
  return String(name).trim();
}

export const SEPARATOR = ', ';

export function formatList(names) {
  return names.map(formatName).join(SEPARATOR);
}
