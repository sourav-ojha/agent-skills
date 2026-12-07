// In-memory task store. Every app start begins empty, so a restart is a fresh seed.
const tasks = [];
let next = 1;

export function create(fields) {
  const task = { id: String(next++), done: false, priority: 'normal', tags: [], due: null, ...fields };
  tasks.push(task);
  return task;
}
export const list = () => tasks.slice();
export const get = (id) => tasks.find((t) => t.id === id) ?? null;
export function update(id, fields) {
  const task = get(id);
  if (!task) return null;
  Object.assign(task, fields);
  return task;
}
export function remove(id) {
  const i = tasks.findIndex((t) => t.id === id);
  if (i === -1) return false;
  tasks.splice(i, 1);
  return true;
}
export function clearCompleted() {
  const before = tasks.length;
  for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i].done) tasks.splice(i, 1);
  return before - tasks.length;
}
export function reset() { tasks.length = 0; next = 1; }
