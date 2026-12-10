import { formatList } from '../index.mjs';

export default function renderList(items) {
  return `<ul>${formatList(items)}</ul>`;
}
