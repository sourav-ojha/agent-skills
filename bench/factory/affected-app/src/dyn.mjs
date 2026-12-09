export async function load(name) {
  const mod = await import(name);
  return mod.default;
}
