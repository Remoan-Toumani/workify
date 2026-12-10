// Lists Clockify workspaces, projects and active tasks for the API key in .env
// Run: node --env-file=.env scripts/clockify-list.mjs

const BASE = process.env.CLOCKIFY_BASE_URL || 'https://api.clockify.me/api/v1';
const KEY = process.env.CLOCKIFY_API_KEY;

if (!KEY) {
  console.error('CLOCKIFY_API_KEY is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

async function api(path) {
  const res = await fetch(BASE + path, { headers: { 'X-Api-Key': KEY } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} on GET ${path}\n${await res.text()}`);
  return res.json();
}

async function getAll(path) {
  const out = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const batch = await api(`${path}${sep}page=${page}&page-size=200`);
    out.push(...batch);
    if (batch.length < 200) return out;
  }
}

const user = await api('/user');
console.log(`User: ${user.name}  (active workspace: ${user.activeWorkspace})`);

const workspaces = await api('/workspaces');
for (const ws of workspaces) {
  console.log(`\n=== Workspace: ${ws.name}  [${ws.id}]`);
  // hydrated=true embeds tasks; the per-project tasks endpoint is admin-only.
  const projects = await getAll(`/workspaces/${ws.id}/projects?archived=false&hydrated=true`);
  for (const p of projects) {
    const client = p.clientName ? `  client: ${p.clientName}` : '';
    console.log(`\n  Project: ${p.name}  [${p.id}]${client}`);
    const tasks = (p.tasks || []).filter((t) => t.status === 'ACTIVE');
    if (!tasks.length) console.log('    (no active tasks)');
    for (const t of tasks) console.log(`    - ${t.name}  [${t.id}]`);
  }
}
