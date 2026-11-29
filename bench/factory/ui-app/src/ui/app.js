// Base UI: lists the tasks from the JSON API and adds new ones. Every benchmark feature builds on this file.
const list = document.getElementById('list');
const count = document.getElementById('count');
const empty = document.getElementById('empty');

function render(items) {
  list.replaceChildren(...items.map((t) => {
    const li = document.createElement('li');
    li.dataset.id = t.id;
    if (t.done) li.classList.add('done');
    const span = document.createElement('span');
    span.className = 'title';
    span.textContent = t.title;
    li.append(span);
    return li;
  }));
  count.textContent = `${items.length} ${items.length === 1 ? 'task' : 'tasks'}`;
  empty.hidden = items.length > 0;
}

async function load() {
  const r = await fetch('/api/tasks');
  render((await r.json()).items);
}

document.getElementById('add').onsubmit = async (e) => {
  e.preventDefault();
  const input = document.getElementById('title');
  const title = input.value.trim();
  if (!title) return;
  await fetch('/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
  input.value = '';
  await load();
};

load();
