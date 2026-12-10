import { formatName } from '../lib/format.mjs';

export default function renderDetail(item) {
  return `<h1>${formatName(item.name)}</h1>`;
}
