// Plans one day from the command line without sending anything to Clockify.
// Run: node --env-file=.env scripts/dry-run.cjs 2026-12-03
'use strict';
const defaults = require('../src/core/defaults');
const { Clockify, loadCatalog, findWaitingTask } = require('../src/core/clockify');
const { planDay } = require('../src/core/planner');
const S = require('../src/core/shared');

(async () => {
  const date = process.argv[2] || S.logicalToday(defaults.day.startHour);
  const settings = structuredClone(defaults);
  settings.clockify.apiKey = process.env.CLOCKIFY_API_KEY;
  const clockify = new Clockify(settings.clockify);
  const catalog = await loadCatalog(clockify);
  Object.assign(settings.waiting, findWaitingTask(catalog) || {});

  const t0 = Date.now();
  const plan = await planDay({ date, settings, catalog, clockify });
  const projects = new Map(catalog.projects.map((p) => [p.id, p]));
  const name = (d) => {
    const p = projects.get(d.projectId);
    const t = p && p.tasks.find((x) => x.id === d.taskId);
    return `${p ? p.name : '(no project)'}${d.suggested ? ' [suggested]' : ''} / ${t ? t.name : '-'}`;
  };

  console.log(`Day ${date}: ${new Date(plan.window.from).toLocaleString()} -> ${new Date(plan.window.to).toLocaleString()}  (${Date.now() - t0} ms)`);
  console.log('Prompts/commits found:', plan.counts);
  console.log('\nDrafts:');
  for (const d of plan.drafts) {
    const ev = d.evidence ? `${d.evidence.prompts.length}p ${d.evidence.commits.length}c ${d.evidence.activity}a` : '';
    console.log(` ${d.selected ? '[x]' : '[ ]'} ${S.hhmm(d.start)}-${S.hhmm(d.end)} ${S.fmtDur(d.end - d.start).padStart(7)} | ${d.folderName || d.kind} | ${name(d)} | ${d.description.slice(0, 90)} | ${ev} ${d.note}`);
  }
  console.log('\nAlready in Clockify:');
  for (const e of plan.existing) console.log(`  ${S.hhmm(e.start)}-${S.hhmm(e.end)} | ${e.projectName} / ${e.taskName} | ${e.description}`);
  if (plan.warnings.length) console.log('\nWarnings:\n  ' + plan.warnings.join('\n  '));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
