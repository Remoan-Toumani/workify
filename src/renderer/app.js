'use strict';
/* global Shared, api */
// `api` is the bridge the preload script exposes on window.
const S = Shared;
const $ = (sel) => document.querySelector(sel);

const params = new URLSearchParams(location.search);
const state = {
  tab: params.get('tab') || 'day',
  settings: null,
  catalog: null,
  catalogError: '',
  date: params.get('date') || '',
  plan: null,
  planError: '',
  loading: false,
  busy: '', // 'ai' | 'push'
  open: new Set(), // draft ids with evidence expanded
  target: 7.25,
  form: null, // settings being edited
  detected: null,
  req: 0,
  pickers: {}, // open state of popovers (date pickers, project picker), by key
  tracker: { form: null, entries: null, page: 1, hasMore: false, loading: false, refreshing: false, error: '', adding: false },
};

// ---------- DOM helpers ----------

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'disabled') el.disabled = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  return el;
}

// 24-hour time field. <input type=time> follows the Windows clock format (often AM/PM).
// Accepts 9, 930, 9:30 or 18:45.
function parseHHMM(v) {
  const m = String(v).trim().match(/^(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2] || 0);
  return hh > 23 || mm > 59 ? null : `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function timeIn(value, onCommit) {
  return h('input', {
    type: 'text', class: 'time-input', value, maxlength: 5, placeholder: 'HH:MM', inputmode: 'numeric',
    onchange: (e) => {
      const v = parseHHMM(e.target.value);
      if (!v) {
        e.target.value = value;
        toast('Use 24-hour time, like 09:30 or 18:45.', 'error');
        return;
      }
      e.target.value = v;
      onCommit(v);
    },
  });
}

function durIn(ms, onCommit) {
  return h('input', {
    type: 'text', class: `duration-input ${ms > 0 ? '' : 'bad'}`, value: S.fmtHM(ms), maxlength: 8, title: 'Duration, like 1:30, 1.5 or 90m',
    onchange: (e) => {
      const min = S.parseDuration(e.target.value);
      if (!min) {
        e.target.value = S.fmtHM(ms);
        toast('Type a duration like 1:30, 1.5 or 90m.', 'error');
        return;
      }
      onCommit(min * S.MIN);
    },
  });
}

const tagName = (id) => ((state.catalog && state.catalog.tags.find((t) => t.id === id)) || { name: '' }).name;
const tagChips = (ids) => ids.map(tagName).filter(Boolean).map((n) => h('span', { class: 'tag' }, n));

// Multi-select for Clockify tags. Edits the ids array in place, so typing elsewhere is not lost.
function tagPicker(ids) {
  const tags = state.catalog ? state.catalog.tags : [];
  const summary = h('summary', { title: 'Tags' });
  const paint = () => summary.replaceChildren(...(ids.length ? tagChips(ids) : [h('span', { class: 'muted' }, '+ Tags')]));
  paint();
  return h('details', { class: 'tag-picker' }, summary,
    h('div', { class: 'tag-menu' }, tags.length ? tags.map((t) => h('label', null,
      h('input', { type: 'checkbox', checked: ids.includes(t.id), onchange: (e) => {
        const i = ids.indexOf(t.id);
        if (e.target.checked && i === -1) ids.push(t.id);
        if (!e.target.checked && i !== -1) ids.splice(i, 1);
        paint();
      } }), t.name)) : h('span', { class: 'muted small' }, 'No tags in this workspace')));
}

const errMsg = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 9000 : 4000);
}

const markReady = () => { document.body.dataset.ready = '1'; };

// ---------- Clockify catalog helpers ----------

const projectById = (id) => (state.catalog ? state.catalog.projects.find((p) => p.id === id) : null);

function projectSelect(value, onChange, emptyLabel = 'Choose project…') {
  const projects = state.catalog ? state.catalog.projects : [];
  return h('select', { class: value ? '' : 'empty', value: value || '', onchange: (e) => onChange(e.target.value) },
    h('option', { value: '' }, emptyLabel),
    projects.map((p) => h('option', { value: p.id }, p.name)));
}

function taskSelect(projectId, value, onChange, emptyLabel = 'No task') {
  const p = projectById(projectId);
  const tasks = p ? p.tasks.filter((t) => t.status !== 'DONE' || t.id === value) : [];
  return h('select', { value: value || '', disabled: !p || !tasks.length, onchange: (e) => onChange(e.target.value) },
    h('option', { value: '' }, p && !tasks.length ? 'Project has no tasks' : emptyLabel),
    tasks.map((t) => h('option', { value: t.id }, t.name)));
}

// ---------- day plan helpers ----------

const workDrafts = () => state.plan.drafts.filter((d) => d.kind === 'work');
const waitingDraft = () => state.plan.drafts.find((d) => d.kind === 'waiting');
const dur = (x) => x.end - x.start;

function recalcWaiting() {
  const w = waitingDraft();
  if (!w || w.manual) return;
  const blocks = [...workDrafts().filter((d) => d.selected), ...state.plan.existing];
  const r = S.placeWaiting({ blocks, targetMs: state.target * S.HOUR, window: state.plan.window, defaultStart: state.plan.defaultStart });
  if (r.start == null) {
    w.selected = false;
    w.end = w.start;
  } else {
    w.start = r.start;
    w.end = r.end;
    if (!w.userUnchecked && !w.note) w.selected = true;
  }
}

// Ticked entries (or entries already in Clockify) that share time with d: Clockify would count it twice.
function overlapsWith(d) {
  if (!d.selected) return [];
  const others = [...state.plan.drafts.filter((x) => x !== d && x.selected), ...state.plan.existing];
  return others.filter((x) => S.overlap(d, x) > 0);
}

// Moves overlapping ticked entries later so none overlaps another, keeping every duration.
// Entries already in Clockify stay where they are; the automatic waiting entry is placed again after.
// Returns how many entries moved.
function settleOverlaps() {
  const w = waitingDraft();
  const movable = state.plan.drafts.filter((d) => d.selected && !(d === w && !w.manual));
  const next = S.removeOverlaps({ blocks: movable, fixed: state.plan.existing });
  let moved = 0;
  movable.forEach((d, i) => {
    if (next[i].start === d.start) return;
    d.start = next[i].start;
    d.end = next[i].end;
    if (d.kind === 'work') d.touched = true;
    moved++;
  });
  recalcWaiting();
  return moved;
}

function fixOverlaps() {
  const moved = settleOverlaps();
  const late = state.plan.drafts.filter((d) => d.selected && d.end > state.plan.window.to).length;
  const still = state.plan.drafts.some((d) => overlapsWith(d).length);
  if (late) toast(`${late > 1 ? `${late} entries now end` : 'An entry now ends'} after the day ends (${S.hhmm(state.plan.window.to)}). Shorten something to make room.`, 'error');
  else if (still) toast('Some entries still overlap. Change their times by hand.', 'error');
  else if (moved) toast(`Moved ${moved} ${moved > 1 ? 'entries' : 'entry'} so nothing overlaps. Every duration stayed the same.`);
  else toast('Nothing overlaps.');
  render();
}

function totals() {
  const work = workDrafts().filter((d) => d.selected).reduce((s, d) => s + dur(d), 0);
  const w = waitingDraft();
  const waiting = w && w.selected ? dur(w) : 0;
  const existing = state.plan.existing.reduce((s, e) => s + dur(e), 0);
  return { work, waiting, existing, total: work + waiting + existing };
}

// ---------- loading ----------

async function loadCatalog(refresh = false) {
  try {
    state.catalog = await api.getCatalog(refresh);
    state.catalogError = '';
    // Loading the catalog can fill in the workspace and the waiting task.
    state.settings = await api.getSettings();
  } catch (e) {
    state.catalog = null;
    state.catalogError = errMsg(e);
  }
  $('#user').textContent = state.catalog ? `${state.catalog.user.name} · ${(state.catalog.workspaces.find((w) => w.id === state.catalog.workspaceId) || {}).name || ''}` : '';
}

async function loadDay() {
  if (mergeDialog) mergeDialog.close(true);
  const req = ++state.req;
  state.tab = 'day';
  state.plan = null;
  state.planError = '';
  if (!state.settings.hasClockifyKey) {
    render();
    markReady();
    return;
  }
  state.loading = true;
  render();
  try {
    if (!state.catalog) await loadCatalog();
    if (!state.catalog) throw new Error(state.catalogError);
    const plan = await api.planDay(state.date);
    if (req !== state.req) return;
    state.plan = plan;
    state.target = plan.targetHours;
    state.open.clear();
    recalcWaiting();
  } catch (e) {
    if (req !== state.req) return;
    state.planError = errMsg(e);
  }
  state.loading = false;
  render();
  const s = state.settings;
  const hasEvidence = state.plan && workDrafts().some((d) => d.evidence.prompts.length || d.evidence.commits.length);
  if (hasEvidence && s.ai.enabled && s.hasAiKey && s.ai.autoDescribe) await describe(true);
  markReady();
}

function goToDate(date) {
  state.date = date;
  loadDay();
}

// ---------- actions ----------

// The AI may split a session again by topic, unless you changed one of its entries:
// then it only rewrites the descriptions you have not edited, one entry at a time.
async function describe(auto = false) {
  const plan = state.plan;
  const work = workDrafts();
  const locked = new Set(work.filter((d) => d.touched || d.inClockify).map((d) => d.sessionId));
  const drafts = work
    .filter((d) => !d.userEdited && !d.inClockify)
    .map((d) => ({ ...d, split: !locked.has(d.sessionId) }));
  if (!drafts.length) return;
  state.busy = 'ai';
  render();
  try {
    const { model, results } = await api.describe(drafts);
    if (state.plan !== plan) return;
    let added = 0;
    for (const r of results) {
      const old = r.ids.map((id) => plan.drafts.find((x) => x.id === id));
      // Skip a session you changed while the AI was writing.
      if (old.some((d) => !d || d.touched || d.userEdited)) continue;
      const first = old[0];
      const parts = r.parts.map((p) => ({ ...first, ...p, taskId: p.taskId || first.taskId, tagIds: [...first.tagIds], ai: true }));
      plan.drafts.splice(plan.drafts.indexOf(first), 1, ...parts);
      for (const d of old.slice(1)) plan.drafts.splice(plan.drafts.indexOf(d), 1);
      for (const d of old) state.open.delete(d.id);
      added += parts.length - old.length;
    }
    recalcWaiting();
    const usedFallback = model !== state.settings.ai.model;
    const split = added !== 0 ? ` The work is now in ${workDrafts().length} entries.` : '';
    if (!auto || usedFallback || split) {
      toast(usedFallback
        ? `${state.settings.ai.model} was busy, so ${model} wrote the descriptions.${split} Check them before sending.`
        : `Descriptions written by AI.${split} Check them before sending.`);
    }
  } catch (e) {
    const busy = /Gemini (429|500|503|504)\b/.test(errMsg(e));
    toast(busy
      ? 'Gemini is busy or out of free requests right now, so the entries are split by your commits. Try “Write descriptions with AI” again in a few minutes.'
      : errMsg(e), 'error');
  } finally {
    state.busy = '';
    render();
  }
}

async function push() {
  const list = state.plan.drafts.filter((d) => d.selected);
  if (!list.length) return;
  const bad = list.filter((d) => !d.projectId || !(d.end > d.start));
  if (bad.length) {
    toast(`${bad.length} ticked ${bad.length > 1 ? 'entries have' : 'entry has'} no project or an end time before the start.`, 'error');
    return;
  }
  const total = list.reduce((s, d) => s + dur(d), 0);
  const clashing = list.filter((d) => overlapsWith(d).length).length;
  const warning = clashing ? `\n\nWarning: ${clashing} of them overlap another entry, so Clockify will count that time twice.` : '';
  if (!confirm(`Send ${list.length} ${list.length > 1 ? 'entries' : 'entry'} (${S.fmtDur(total)}) to Clockify for ${dayLabel(state.date)}?${warning}`)) return;
  state.busy = 'push';
  render();
  try {
    const payload = list.map((d) => ({ id: d.id, mergedIds: d.mergedIds, start: d.start, end: d.end, projectId: d.projectId, taskId: d.taskId, description: d.description, billable: d.billable, tagIds: d.tagIds }));
    const results = await api.push(payload);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) toast(`${results.length - failed.length} sent, ${failed.length} failed: ${failed[0].error}`, 'error');
    else toast(`${results.length} ${results.length > 1 ? 'entries' : 'entry'} sent to Clockify.`);
  } catch (e) {
    toast(errMsg(e), 'error');
  }
  state.busy = '';
  await loadDay();
}

async function addMapping(mapping) {
  const next = structuredClone(state.settings);
  next.mappings = next.mappings.filter((m) => m.path.toLowerCase() !== mapping.path.toLowerCase());
  next.mappings.push(mapping);
  state.settings = await api.saveSettings(next);
}

async function rememberFolder(d) {
  await addMapping({ path: d.projectPath, projectId: d.projectId, taskId: '', ignore: false });
  for (const x of workDrafts()) if (x.projectPath === d.projectPath) { x.mapped = true; x.suggested = false; }
  toast(`${d.folderName} will always go to ${projectById(d.projectId).name}.`);
  render();
}

async function ignoreFolder(d) {
  await addMapping({ path: d.projectPath, projectId: '', taskId: '', ignore: true });
  state.plan.drafts = state.plan.drafts.filter((x) => x.projectPath !== d.projectPath);
  recalcWaiting();
  toast(`${d.folderName} is excluded. You can include it again in Settings → Excluded folders.`);
  render();
}

// ---------- merge entries ----------

const MERGE_ICON = 'M4 2.5v2.5c0 2.5 4 3 4 6v2.5M12 2.5v2.5c0 2.5-4 3-4 6';
// Work entries that can still be merged: not sent to Clockify yet, in time order.
const mergeable = () => workDrafts().filter((d) => !d.inClockify).sort((a, b) => a.start - b.start);
const longest = (a, b) => (dur(b) > dur(a) ? b : a);
let mergeDialog = null; // the open merge dialog: { close(force) }

// The picked entries' own descriptions joined, for when the AI cannot write one.
function joinedDescription(list) {
  const seen = new Set();
  return list.map((d) => (d.description || '').trim())
    .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .join('; ');
}

// Replaces the picked entries with one. It starts where the first one starts and lasts as
// long as all of them together; the longest one gives the project, task and folder.
// Ticked entries in its way move later. Returns how many moved.
function mergeDrafts(list, { description, taskId, ai }) {
  const plan = state.plan;
  const base = list.reduce(longest);
  const total = list.reduce((s, d) => s + dur(d), 0);
  const evidence = (key) => list.flatMap((d) => (d.evidence ? d.evidence[key] : [])).sort((a, b) => a.time - b.time);
  const mergedIds = list.flatMap((d) => d.mergedIds || [d.id]);
  const merged = {
    ...base,
    id: mergedIds.join('+'),
    mergedIds, // recorded as sent with it, so a new scan does not offer them again
    start: list[0].start,
    end: list[0].start + total,
    description,
    taskId: taskId || base.taskId,
    tagIds: [...new Set(list.flatMap((d) => d.tagIds))],
    evidence: {
      prompts: evidence('prompts'),
      commits: evidence('commits'),
      activity: list.reduce((s, d) => s + ((d.evidence && d.evidence.activity) || 0), 0),
    },
    selected: list.some((d) => d.selected),
    touched: true,
    userEdited: true, // "Write descriptions with AI" leaves its description alone
    ai,
    note: '',
  };
  plan.drafts.splice(plan.drafts.indexOf(list[0]), 1, merged);
  plan.drafts = plan.drafts.filter((d) => !list.includes(d));
  for (const d of list) state.open.delete(d.id);
  recalcWaiting();
  return overlapsWith(merged).length ? settleOverlaps() : 0;
}

function openMerge() {
  const list = mergeable();
  const picked = new Set();
  const s = state.settings;
  const aiReady = s.ai.enabled && s.hasAiKey;
  const modal = $('#modal');
  let busy = false;
  let closed = false;

  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close(force = false) {
    if (closed || (busy && !force)) return;
    closed = true;
    modal.hidden = true;
    modal.replaceChildren();
    document.removeEventListener('keydown', onKey);
    mergeDialog = null;
  }

  const projectLabel = (d) => {
    const p = projectById(d.projectId);
    const t = p && p.tasks.find((x) => x.id === d.taskId);
    return [p ? p.name : d.folderName, t ? t.name : ''].filter(Boolean).join(' / ');
  };

  const rows = h('fieldset', { class: 'merge-list' }, list.map((d) => {
    const row = h('label', { class: `merge-row ${d.selected ? '' : 'off'}` },
      h('input', { type: 'checkbox', onchange: (e) => {
        if (e.target.checked) picked.add(d);
        else picked.delete(d);
        row.classList.toggle('picked', e.target.checked);
        paint();
      } }),
      h('span', { class: 'merge-time' }, h('strong', null, `${S.hhmm(d.start)}–${S.hhmm(d.end)}`), h('span', { class: 'muted' }, S.fmtHM(dur(d)))),
      h('span', { class: 'merge-main' },
        h('span', { class: 'merge-desc' }, d.description || h('span', { class: 'muted' }, 'No description')),
        h('span', { class: 'merge-sub' }, dotEl((projectById(d.projectId) || {}).color), projectLabel(d),
          h('span', null, '·'), evidenceText(d), d.selected ? null : h('span', { class: 'badge' }, 'Unticked'))));
    return row;
  }));

  const foot = h('div', { class: 'modal-foot' });
  function paint() {
    const sel = list.filter((d) => picked.has(d));
    const total = sel.reduce((sum, d) => sum + dur(d), 0);
    let hint = 'Pick at least 2 entries.';
    if (sel.length >= 2) {
      hint = new Set(sel.map((d) => d.projectId)).size > 1
        ? `They are in different projects. The merged entry goes to ${projectLabel(sel.reduce(longest))}, the longest one.`
        : `One entry from ${S.hhmm(sel[0].start)} to ${S.hhmm(sel[0].start + total)}, in ${projectLabel(sel.reduce(longest))}.`;
    }
    foot.replaceChildren(
      h('div', { class: 'modal-sum' },
        h('strong', null, sel.length ? `${plural(sel.length, 'entry', 'entries')} · ${S.fmtDur(total)}` : 'Nothing picked yet'),
        h('span', { class: 'muted small' }, hint)),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn', disabled: busy, onclick: () => close() }, 'Cancel'),
        h('button', { class: 'btn primary', disabled: busy || sel.length < 2, onclick: run },
          busy ? (aiReady ? 'Writing description…' : 'Merging…') : sel.length >= 2 ? `Merge ${sel.length} entries` : 'Merge')));
  }

  async function run() {
    const sel = list.filter((d) => picked.has(d));
    const plan = state.plan;
    const base = sel.reduce(longest);
    busy = true;
    rows.disabled = true;
    paint();
    let result = null;
    let error = '';
    if (aiReady) {
      try {
        const r = await api.describeMerge({
          entries: sel.map(({ start, end, description, evidence }) => ({ start, end, description, evidence })),
          projectId: base.projectId,
          pickTask: !!base.autoTask,
        });
        result = { description: r.description, taskId: r.taskId, ai: true };
      } catch (e) {
        error = errMsg(e);
      }
    }
    busy = false;
    close();
    if (state.plan !== plan) return; // another day was opened meanwhile
    if (!result) result = { description: joinedDescription(sel), taskId: null, ai: false };
    const moved = mergeDrafts(sel, result);
    render();
    const done = `Merged ${sel.length} entries into one (${S.fmtDur(sel.reduce((sum, d) => sum + dur(d), 0))}).`;
    const room = moved ? ` ${plural(moved, 'entry', 'entries')} moved later to make room.` : '';
    if (result.ai) toast(`${done} AI wrote its description from their descriptions and commits.${room}`);
    else if (!aiReady) toast(`${done} Their descriptions were joined, since AI is off. Edit it before sending.${room}`);
    else if (/Gemini (429|500|503|504)\b/.test(error)) toast(`${done} Gemini is busy or out of free requests, so their descriptions were joined. Edit it before sending.${room}`, 'error');
    else toast(`${done} The AI failed (${error}), so their descriptions were joined. Edit it before sending.${room}`, 'error');
  }

  paint();
  modal.replaceChildren(h('div', { class: 'modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'merge-title' },
    h('div', { class: 'modal-head' },
      h('span', { class: 'modal-icon' }, svgIcon(MERGE_ICON, 20)),
      h('div', { class: 'modal-title' },
        h('h2', { id: 'merge-title' }, 'Merge entries'),
        h('p', { class: 'muted' }, aiReady
          ? 'Pick the entries that are one piece of work. They become one entry, and AI writes its description from their descriptions and commits.'
          : 'Pick the entries that are one piece of work. They become one entry with their descriptions joined. Turn on AI in Settings to have it written for you.')),
      h('button', { class: 'btn icon ghost', title: 'Close', onclick: () => close() }, '×')),
    rows,
    foot));
  modal.onclick = (e) => { if (e.target === modal) close(); };
  modal.hidden = false;
  document.addEventListener('keydown', onKey);
  mergeDialog = { close };
}

// ---------- day view ----------

function dayLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}

function svgIcon(d, size = 16) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round' })) svg.setAttribute(k, v);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
const PLUS_CIRCLE_ICON = 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 5.5v5M5.5 8h5';
const PLAY_ICON = 'M5.5 3.8v8.4l6.5-4.2z';
const TRASH_ICON = 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5';
const CALENDAR_ICON ='M3.5 3.5h9a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM2.5 6.5h11M5.5 2v3M10.5 2v3';

const ymdOf = (date) => S.ymd(date);
const monthOf = (dateStr) => dateStr.slice(0, 7);
function addMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  return S.ymd(new Date(y, m - 1 + n, 1)).slice(0, 7);
}

// Popovers (date pickers, project picker) keep their open state here, by key.
const popover = (key) => state.pickers[key] || (state.pickers[key] = { open: false, month: '', expanded: '' });

function closePopovers(except) {
  let changed = false;
  for (const [k, p] of Object.entries(state.pickers)) {
    if (k !== except && p.open) { p.open = false; changed = true; }
  }
  return changed;
}

function shortDate(ds, today) {
  if (ds === today) return 'Today';
  if (ds === S.addDays(today, -1)) return 'Yesterday';
  const [y, m, d] = ds.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

const DAY_NAMES = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
// First day of the week, 0 = Sunday … 6 = Saturday, from the Clockify profile; Monday until it has loaded.
const firstDowOr = () => {
  const i = state.catalog ? DAY_NAMES.indexOf(state.catalog.user.weekStart) : -1;
  return i >= 0 ? i : 1;
};

// Calendar popover (week starts as in Clockify). opts.max: last day that can be picked; opts.today: the day marked as today.
function datePickerFor(key, value, onPick, opts = {}) {
  const today = opts.today || S.ymd(new Date());
  const max = opts.max || '9999-12-31';
  const p = popover(key);
  const trigger = h('button', {
    class: `btn date-trigger ${p.open ? 'open' : ''}`, title: 'Pick a day',
    onclick: () => { closePopovers(key); p.open = !p.open; p.month = monthOf(value); render(); },
  }, svgIcon(CALENDAR_ICON), shortDate(value, today));

  const wrap = h('div', { class: 'datepicker', onclick: (e) => e.stopPropagation() }, trigger);
  if (!p.open) return wrap;

  const [cy, cm] = p.month.split('-').map(Number);
  const first = new Date(cy, cm - 1, 1);
  const fd = firstDowOr();
  const lead = (first.getDay() - fd + 7) % 7;
  const days = Array.from({ length: 42 }, (_, i) => new Date(cy, cm - 1, 1 - lead + i));
  const dows = Array.from({ length: 7 }, (_, i) => ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][(fd + i) % 7]);
  const pick = (ds) => { p.open = false; onPick(ds); };
  const yesterday = S.addDays(today, -1);

  wrap.append(h('div', { class: 'calendar' },
    h('div', { class: 'cal-head' },
      h('button', { class: 'cal-nav', title: 'Previous month', onclick: () => { p.month = addMonths(p.month, -1); render(); } }, '‹'),
      h('strong', null, first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })),
      h('button', { class: 'cal-nav', title: 'Next month', disabled: p.month >= monthOf(max), onclick: () => { p.month = addMonths(p.month, 1); render(); } }, '›')),
    h('div', { class: 'cal-grid' },
      dows.map((d) => h('span', { class: 'cal-dow' }, d)),
      days.map((d) => {
        const ds = ymdOf(d);
        const cls = ['cal-day', d.getMonth() !== cm - 1 ? 'other' : '', ds === today ? 'today' : '', ds === value ? 'selected' : ''].join(' ');
        return h('button', { class: cls, disabled: ds > max, onclick: () => pick(ds) }, d.getDate());
      })),
    h('div', { class: 'cal-foot' },
      h('button', { class: 'link', disabled: value === yesterday, onclick: () => pick(yesterday) }, 'Yesterday'),
      h('button', { class: 'link', disabled: value === today || today > max, onclick: () => pick(today) }, 'Today'))));
  return wrap;
}

const dotEl = (color) => {
  const el = h('span', { class: 'pdot' });
  el.style.background = color || 'var(--faint)';
  return el;
};

// Clockify-style project picker: search, projects with their colour, tasks under each project.
function projectPicker(key, sel, onChange) {
  const p = popover(key);
  const project = projectById(sel.projectId);
  const task = project && project.tasks.find((t) => t.id === sel.taskId);
  const trigger = h('button', {
    class: `pp-trigger ${project ? 'set' : ''}`, title: 'Project and task',
    onclick: () => { closePopovers(key); p.open = !p.open; p.expanded = sel.projectId; render(); },
  }, project ? [dotEl(project.color), h('span', { class: 'pp-label' }, project.name + (task ? `: ${task.name}` : ''))]
    : [svgIcon(PLUS_CIRCLE_ICON), 'Project']);
  if (project && project.color) trigger.style.color = project.color;

  const wrap = h('div', { class: 'popover-wrap', onclick: (e) => e.stopPropagation() }, trigger);
  if (!p.open) return wrap;

  const choose = (projectId, taskId) => { p.open = false; onChange(projectId, taskId); };
  const list = h('div', { class: 'pp-list' });
  const fill = (query) => {
    const q = query.trim().toLowerCase();
    const items = [h('button', { class: 'pp-item none', onclick: () => choose('', '') }, 'No project')];
    for (const pr of state.catalog.projects) {
      const tasks = pr.tasks.filter((t) => t.status !== 'DONE');
      const nameHit = pr.name.toLowerCase().includes(q);
      const taskHits = q ? tasks.filter((t) => t.name.toLowerCase().includes(q)) : [];
      if (q && !nameHit && !taskHits.length) continue;
      const showTasks = q ? (nameHit ? tasks : taskHits) : p.expanded === pr.id ? tasks : [];
      items.push(h('div', { class: `pp-row ${sel.projectId === pr.id ? 'active' : ''}` },
        h('button', { class: 'pp-item project', onclick: () => choose(pr.id, '') }, dotEl(pr.color), h('span', null, pr.name)),
        tasks.length && !q ? h('button', { class: 'pp-count', onclick: () => { p.expanded = p.expanded === pr.id ? '' : pr.id; fill(search.value); } },
          `${plural(tasks.length, 'task', 'tasks')} ${p.expanded === pr.id ? '▴' : '▾'}`) : null));
      for (const t of showTasks) {
        items.push(h('button', { class: `pp-item task ${sel.taskId === t.id ? 'active' : ''}`, onclick: () => choose(pr.id, t.id) }, t.name));
      }
    }
    list.replaceChildren(...items);
  };
  const search = h('input', { type: 'text', class: 'pp-search', placeholder: 'Search project or task', oninput: (e) => fill(e.target.value) });
  fill('');
  wrap.append(h('div', { class: 'popover pp' }, search, list));
  requestAnimationFrame(() => search.focus());
  return wrap;
}

function dayHeader() {
  const today = S.logicalToday(state.settings.day.startHour);
  const sh = S.pad(state.settings.day.startHour);
  return h('div', { class: 'day-header' },
    h('div', { class: 'day-title' },
      h('h1', null, dayLabel(state.date)),
      h('span', { class: 'muted' }, `${sh}:00 to ${sh}:00 next day`)),
    h('div', { class: 'date-nav' },
      h('button', { class: 'btn ghost', disabled: state.date === today, onclick: () => goToDate(today) }, 'Today'),
      h('button', { class: 'btn icon', title: 'Previous day', onclick: () => goToDate(S.addDays(state.date, -1)) }, '‹'),
      datePickerFor('day', state.date, goToDate, { max: today, today }),
      h('button', { class: 'btn icon', title: 'Next day', disabled: state.date >= today, onclick: () => goToDate(S.addDays(state.date, 1)) }, '›')),
    h('div', { class: 'day-actions' },
      h('button', { class: 'btn', disabled: !(state.plan && !state.loading && !state.busy && mergeable().length >= 2),
        title: 'Join entries that are one piece of work into one entry', onclick: openMerge }, svgIcon(MERGE_ICON), 'Merge with AI'),
      h('button', { class: 'btn', disabled: state.loading, onclick: () => loadDay() }, '↻ Scan again')));
}

function card(title, body, ...actions) {
  return h('div', { class: 'card empty-card' }, h('h2', null, title), h('p', null, body), actions);
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function summary() {
  const t = totals();
  const { minHours, maxHours } = state.settings.day;
  const hours = t.total / S.HOUR;
  const status = hours < minHours - 0.01 ? 'under' : hours > maxHours + 0.01 ? 'over' : 'ok';
  const statusText = { ok: 'In your range', under: `Under ${minHours}h`, over: `Over ${maxHours}h: check the entries` }[status];

  // Bar: your total, the min–max range as a band, and the target as a marker.
  const scale = Math.max(maxHours * 1.12, hours, state.target, 1);
  const pct = (x) => `${Math.min(100, (x / scale) * 100)}%`;
  const fill = h('div', { class: `bar-fill ${status}` });
  fill.style.width = pct(hours);
  const band = h('div', { class: 'bar-range', title: `Your range: ${minHours}–${maxHours}h` });
  band.style.left = pct(minHours);
  band.style.width = `${((maxHours - minHours) / scale) * 100}%`;
  const marker = h('div', { class: 'bar-target', title: `Target: ${state.target}h` });
  marker.style.left = pct(state.target);

  const stat = (label, value, sub, cls = '') => h('div', { class: `stat ${cls}` },
    h('span', { class: 'label' }, label), h('span', { class: 'value' }, value), h('span', { class: 'sub' }, sub));
  const nWork = workDrafts().filter((d) => d.selected).length;
  const c = state.plan.counts;
  return h('section', { id: 'summary', class: 'summary card' },
    h('div', { class: 'stats' },
      stat('Work found', S.fmtDur(t.work), plural(nWork, 'entry', 'entries')),
      stat('Waiting for tasks', S.fmtDur(t.waiting), t.waiting ? 'Fills up to the target' : 'Not needed'),
      stat('Already in Clockify', S.fmtDur(t.existing), plural(state.plan.existing.length, 'entry', 'entries')),
      stat('Total', S.fmtDur(t.total), statusText, `total ${status}`),
      h('label', { class: 'stat target' }, h('span', { class: 'label' }, 'Target'),
        h('div', { class: 'target-input' },
          h('input', { type: 'number', min: 0, max: 24, step: 0.25, value: state.target,
            onchange: (e) => { const v = parseFloat(e.target.value); if (v >= 0) { state.target = v; recalcWaiting(); render(); } } }),
          h('span', null, 'h')),
        h('span', { class: 'sub' }, `Range ${minHours}–${maxHours}h`))),
    h('div', { class: 'bar' }, fill, band, marker),
    h('div', { class: 'sources' },
      h('span', { class: 'src' }, h('i', { class: 'dot claude' }), plural(c.claude, 'Claude Code prompt', 'Claude Code prompts')),
      h('span', { class: 'src' }, h('i', { class: 'dot cursor' }), plural(c.cursor, 'Cursor prompt', 'Cursor prompts')),
      h('span', { class: 'src' }, h('i', { class: 'dot git' }), plural(c.git, 'commit', 'commits'))));
}

function warningsBox() {
  if (!state.plan.warnings.length) return null;
  return h('section', { class: 'warnings' }, state.plan.warnings.map((w) => h('div', null, w)));
}

function timeCell(d) {
  const sh = state.settings.day.startHour;
  const changed = () => {
    if (d.kind === 'waiting') d.manual = true;
    else {
      d.touched = true;
      recalcWaiting();
    }
    render();
  };
  const set = (key) => (v) => {
    d[key] = S.atTime(state.date, v, sh);
    changed();
  };
  return h('td', { class: 'time' },
    h('div', { class: 'time-range' },
      timeIn(S.hhmm(d.start), set('start')),
      h('span', { class: 'muted' }, '–'),
      timeIn(S.hhmm(d.end), set('end')),
      durIn(dur(d), (ms) => { d.end = d.start + ms; changed(); })),
    d.manual ? h('div', { class: 'duration' }, 'Edited by hand') : null);
}

// "2 prompts · 1 commit"
function evidenceText(d) {
  const { prompts, commits } = d.evidence;
  const parts = [];
  if (prompts.length) parts.push(plural(prompts.length, 'prompt', 'prompts'));
  if (commits.length) parts.push(plural(commits.length, 'commit', 'commits'));
  return parts.join(' · ') || 'Activity only';
}

function evidenceSummary(d) {
  if (!d.evidence) return h('span', { class: 'muted small' }, d.manual ? 'Edited' : 'Fills the day');
  const open = state.open.has(d.id);
  return h('button', { class: `source-btn ${open ? 'open' : ''}`, title: 'Show what this entry is based on',
    onclick: () => { open ? state.open.delete(d.id) : state.open.add(d.id); render(); } },
  evidenceText(d), h('span', { class: 'caret' }, open ? '▴' : '▾'));
}

// Grows a textarea to fit its text, so long descriptions are fully visible.
function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = `${Math.max(64, el.scrollHeight + 2)}px`;
}

function descInput(d) {
  return h('textarea', {
    class: 'desc-input', rows: 2, value: d.description, placeholder: 'What did you work on?', spellcheck: 'false',
    oninput: (e) => { d.description = e.target.value; d.userEdited = true; d.touched = true; autoGrow(e.target); },
  });
}

function evidenceRow(d) {
  const item = (time, tag, text) => h('li', null, h('span', { class: 'ev-time' }, S.hhmm(time)), h('span', { class: 'chip' }, tag), h('span', { class: 'ev-text' }, text));
  return h('tr', { class: 'evidence' }, h('td', { colspan: 5 },
    h('div', { class: 'ev-grid' },
      h('div', null, h('h4', null, 'Prompts'), d.evidence.prompts.length
        ? h('ul', null, d.evidence.prompts.map((p) => item(p.time, p.source === 'claude' ? 'Claude' : 'Cursor', p.text)))
        : h('p', { class: 'muted small' }, 'None')),
      h('div', null, h('h4', null, 'Commits'), d.evidence.commits.length
        ? h('ul', null, d.evidence.commits.map((c) => item(c.time, c.hash, c.text)))
        : h('p', { class: 'muted small' }, 'None')))));
}

function draftRow(d) {
  const selectedButNoProject = d.selected && !d.projectId;
  const row = h('tr', { class: [d.selected ? '' : 'off', selectedButNoProject ? 'invalid' : '', d.kind].join(' ') },
    h('td', { class: 'check' }, h('input', { type: 'checkbox', checked: d.selected, title: 'Send this entry',
      onchange: (e) => { d.selected = e.target.checked; d.touched = true; if (d.kind === 'waiting') d.userUnchecked = !d.selected; else recalcWaiting(); render(); } })),
    timeCell(d),
    h('td', { class: 'project' },
      projectSelect(d.projectId, (v) => {
        // The parts of one session come from the same folder, so they move together.
        const same = d.kind === 'work' ? workDrafts().filter((x) => x.sessionId === d.sessionId && x.projectId === d.projectId) : [d];
        for (const x of same) {
          x.projectId = v;
          x.taskId = '';
          x.suggested = false;
          x.touched = true;
          x.billable = !!(projectById(v) || {}).billable;
          if (v && x.kind === 'work' && !x.mapped) x.pickedByHand = true;
        }
        render();
      }),
      taskSelect(d.projectId, d.taskId, (v) => { d.taskId = v; d.autoTask = false; d.touched = true; render(); }, d.autoTask ? 'No task (pick one)' : 'No task'),
      d.kind === 'work' && !d.mapped ? h('div', { class: 'folder-actions' },
        d.suggested ? h('span', { class: 'badge' }, 'Suggested') : null,
        d.projectId ? h('button', { class: 'link', onclick: () => rememberFolder(d) }, `Always use for ${d.folderName}`) : null,
        h('button', { class: 'link subtle', onclick: () => ignoreFolder(d) }, 'Exclude folder')) : null),
    h('td', { class: 'desc' },
      descInput(d),
      h('div', { class: 'meta' },
        tagPicker(d.tagIds),
        d.kind === 'work' ? h('span', { class: 'folder', title: d.projectPath }, d.folderName) : h('span', { class: 'folder' }, 'Waiting for tasks'),
        d.ai ? h('span', { class: 'badge ai' }, 'AI') : null,
        d.note ? h('span', { class: 'note' }, d.note) : null,
        overlapsWith(d).slice(0, 1).map((o) => [
          h('span', { class: 'note clash' }, `Overlaps ${S.hhmm(o.start)}–${S.hhmm(o.end)}`),
          h('button', { class: 'link fix-times', title: 'Move entries later so none overlaps. Durations stay the same.', onclick: fixOverlaps }, 'Fix times'),
        ]))),
    h('td', { class: 'source' }, evidenceSummary(d)));
  // Coloured edge in the project's Clockify colour.
  const project = projectById(d.projectId);
  row.style.setProperty('--proj', project && project.color ? project.color : 'var(--border-strong)');
  return state.open.has(d.id) && d.evidence ? [row, evidenceRow(d)] : [row];
}

function entriesTable() {
  const drafts = state.plan.drafts;
  if (!workDrafts().length && !state.plan.existing.length) {
    return h('section', { class: 'card entries-card' },
      h('div', { class: 'nothing' }, h('strong', null, 'No commits or prompts found for this day.'),
        h('span', { class: 'muted' }, ' You can still log it as waiting for tasks below.')),
      table([waitingDraft()].filter(Boolean)));
  }
  return h('section', { class: 'card entries-card' }, table(drafts));
}

function table(drafts) {
  return h('table', { class: 'entries' },
    h('thead', null, h('tr', null,
      h('th', null, ''), h('th', null, 'Time'), h('th', null, 'Project and task'), h('th', null, 'Description'), h('th', null, 'Based on'))),
    h('tbody', null, drafts.map(draftRow)));
}

function existingList() {
  const list = state.plan.existing;
  if (!list.length) return null;
  return h('section', { class: 'card existing' },
    h('h3', null, 'Already in Clockify'),
    h('ul', null, [...list].sort((a, b) => a.start - b.start).map((e) => h('li', null,
      h('span', { class: 'ev-time' }, `${S.hhmm(e.start)}–${e.running ? 'now' : S.hhmm(e.end)}`),
      h('span', { class: 'ex-dur' }, S.fmtDur(dur(e))),
      h('span', { class: 'ex-proj' }, [e.projectName, e.taskName].filter(Boolean).join(' / ') || 'No project'),
      h('span', { class: 'ev-text' }, e.description),
      tagChips(e.tagIds)))));
}

function actionBar() {
  const selected = state.plan.drafts.filter((d) => d.selected);
  const total = selected.reduce((s, d) => s + dur(d), 0);
  const s = state.settings;
  const aiReady = s.ai.enabled && s.hasAiKey;
  return h('div', { id: 'actions', class: 'action-bar' },
    h('div', { class: 'left' },
      h('button', { class: 'btn', disabled: !!state.busy || !aiReady || !workDrafts().length, onclick: () => describe(false) },
        state.busy === 'ai' ? 'Writing…' : 'Write descriptions with AI'),
      !aiReady ? h('span', { class: 'muted small' }, s.ai.enabled ? 'Add a Gemini key in Settings to use AI.' : 'AI is off in Settings.') : null),
    h('button', { class: 'btn primary', disabled: !!state.busy || !selected.length, onclick: push },
      state.busy === 'push' ? 'Sending…' : selected.length ? `Send ${selected.length} ${selected.length > 1 ? 'entries' : 'entry'} · ${S.fmtDur(total)}` : 'Nothing to send'));
}

function renderDay(main) {
  main.append(dayHeader());
  if (!state.settings.hasClockifyKey) {
    main.append(card('Connect Clockify', 'Add your Clockify API key in Settings to get started.',
      h('button', { class: 'btn primary', onclick: () => openSettings() }, 'Open Settings')));
    return;
  }
  if (state.loading) {
    main.append(h('div', { class: 'loading' }, h('div', { class: 'spinner' }), 'Reading your commits and prompts…'));
    return;
  }
  if (state.planError) {
    main.append(card('Something went wrong', state.planError, h('button', { class: 'btn', onclick: () => loadDay() }, 'Try again')));
    return;
  }
  if (!state.plan) return;
  main.append(summary());
  const w = warningsBox();
  if (w) main.append(w);
  main.append(entriesTable());
  const ex = existingList();
  if (ex) main.append(ex);
  main.append(actionBar());
}

// ---------- tracker view: manual entries + history ----------

const PAGE_SIZE = 50;
const calendarToday = () => S.ymd(new Date());

// Project, task and tags carry over from the last entry you added, like adding several in a row.
function newManualForm(prev) {
  const now = S.hhmm(Date.now());
  return {
    description: '',
    projectId: prev ? prev.projectId : '',
    taskId: prev ? prev.taskId : '',
    tagIds: prev ? [...prev.tagIds] : [...state.settings.tags.work],
    date: calendarToday(),
    start: now,
    end: now,
  };
}

// Calendar times on the chosen date. An end before the start means the next day, as in Clockify.
function manualRange(f) {
  const [y, m, d] = f.date.split('-').map(Number);
  const at = (hhmm) => {
    const [hh, mm] = hhmm.split(':').map(Number);
    return new Date(y, m - 1, d, hh, mm).getTime();
  };
  const start = at(f.start);
  let end = at(f.end);
  if (end < start) end += 24 * S.HOUR;
  return { start, end };
}

async function addManual() {
  const t = state.tracker;
  const f = t.form;
  if (!f.description.trim()) { toast('Write what you worked on.', 'error'); return; }
  if (!f.projectId) { toast('Choose a project.', 'error'); return; }
  const { start, end } = manualRange(f);
  if (!(end > start)) { toast('Set a start and end time, or a duration.', 'error'); return; }
  t.adding = true;
  render();
  try {
    await api.createEntry({
      start, end, projectId: f.projectId, taskId: f.taskId, description: f.description.trim(),
      billable: !!(projectById(f.projectId) || {}).billable, tagIds: f.tagIds,
    });
    toast(`Added ${S.fmtHM(end - start)} to Clockify.`);
    t.form = newManualForm(f);
    state.plan = null; // the Day page has to see the new entry
    await loadEntries(1);
  } catch (e) {
    toast(errMsg(e), 'error');
  }
  t.adding = false;
  render();
}

function useAgain(e) {
  const f = state.tracker.form;
  Object.assign(f, newManualForm(), { description: e.description, projectId: e.projectId, taskId: e.taskId, tagIds: [...e.tagIds] });
  render();
  $('#main').scrollTop = 0;
  requestAnimationFrame(() => { const d = $('.manual-desc'); if (d) d.focus(); });
}

async function deleteEntry(e) {
  const what = e.description ? `"${e.description}"` : 'this entry';
  if (!confirm(`Delete ${what} (${S.fmtHM((e.end || Date.now()) - e.start)}) from Clockify? This cannot be undone.`)) return;
  try {
    await api.deleteEntry(e.id);
    toast('Deleted from Clockify.');
    state.plan = null;
    const t = state.tracker;
    await loadEntries(t.entries.length === 1 && t.page > 1 ? t.page - 1 : t.page);
  } catch (err) {
    toast(errMsg(err), 'error');
  }
}

async function loadEntries(page) {
  const t = state.tracker;
  t.loading = true;
  t.error = '';
  renderTrackerList();
  try {
    const r = await api.listEntries(page, PAGE_SIZE);
    t.entries = r.entries;
    t.hasMore = r.hasMore;
    t.page = page;
  } catch (e) {
    t.error = errMsg(e);
  }
  t.loading = false;
  renderTrackerList();
}

// Fetches projects, tasks and tags again, then the page of entries you are on, for changes made
// in Clockify itself. The Day page keeps its plan; it has its own Scan again.
async function refreshTracker() {
  const t = state.tracker;
  if (t.loading || t.refreshing) return;
  t.refreshing = true;
  render();
  await loadCatalog(true);
  if (state.catalog) await loadEntries(t.page);
  t.refreshing = false;
  render();
}

// Re-renders only the list, so typing in the entry bar is not interrupted.
function renderTrackerList() {
  if (state.tab !== 'tracker') return;
  const el = document.getElementById('tracker-list');
  if (el) el.replaceWith(trackerList());
  else render();
}

function manualBar() {
  const t = state.tracker;
  const f = t.form;
  const { start, end } = manualRange(f);
  const sep = () => h('span', { class: 'sep' });
  return h('section', { class: 'card manual' },
    h('input', {
      type: 'text', class: 'manual-desc', placeholder: 'What have you worked on?', value: f.description,
      oninput: (e) => { f.description = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter') addManual(); },
    }),
    projectPicker('manual-project', f, (projectId, taskId) => { f.projectId = projectId; f.taskId = taskId; render(); }),
    sep(),
    h('div', { class: 'manual-tags' }, tagPicker(f.tagIds)),
    sep(),
    h('div', { class: 'manual-times' },
      timeIn(f.start, (v) => { f.start = v; render(); }),
      h('span', { class: 'muted' }, '–'),
      timeIn(f.end, (v) => { f.end = v; render(); })),
    datePickerFor('manual-date', f.date, (d) => { f.date = d; render(); }),
    sep(),
    durIn(end - start, (ms) => { f.end = S.hhmm(start + ms); render(); }),
    h('button', { class: 'btn primary', disabled: t.adding, onclick: addManual }, t.adding ? 'Adding…' : 'Add'));
}

function weekStart(ds) {
  const [y, m, d] = ds.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return S.addDays(ds, -((date.getDay() - firstDowOr() + 7) % 7));
}

function weekLabel(ws) {
  const thisWeek = weekStart(calendarToday());
  if (ws === thisWeek) return 'This week';
  if (ws === S.addDays(thisWeek, -7)) return 'Last week';
  const fmt = (ds) => { const [y, m, d] = ds.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); };
  return `${fmt(ws)} – ${fmt(S.addDays(ws, 6))}`;
}

function dayGroupLabel(ds) {
  const today = calendarToday();
  if (ds === today) return 'Today';
  if (ds === S.addDays(today, -1)) return 'Yesterday';
  const [y, m, d] = ds.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

const entryMs = (e) => (e.end || Date.now()) - e.start;
const sumMs = (list) => list.reduce((s, e) => s + entryMs(e), 0);

function entryRow(e) {
  const project = e.projectName
    ? h('div', { class: 'te-project', title: `${e.projectName}${e.taskName ? `: ${e.taskName}` : ''}` }, dotEl(e.projectColor),
      h('span', null, e.projectName + (e.taskName ? `: ${e.taskName}` : '')))
    : h('div', { class: 'te-project muted' }, 'No project');
  if (e.projectColor) project.style.color = e.projectColor;
  return h('div', { class: 'te-row' },
    h('div', { class: 'te-desc', title: e.description }, e.description || h('span', { class: 'muted' }, '(no description)')),
    project,
    h('div', { class: 'te-tags' }, e.tagNames.map((n) => h('span', { class: 'tag' }, n))),
    h('span', { class: `te-billable ${e.billable ? '' : 'off'}`, title: e.billable ? 'Billable' : 'Not billable' }, '$'),
    h('div', { class: 'te-time' }, `${S.hhmm(e.start)} – ${e.running ? 'now' : S.hhmm(e.end)}`),
    h('div', { class: 'te-dur' }, e.running ? 'Running' : S.fmtHM(entryMs(e))),
    h('div', { class: 'te-actions' },
      h('button', { class: 'icon-btn', title: 'Use again', onclick: () => useAgain(e) }, svgIcon(PLAY_ICON)),
      h('button', { class: 'icon-btn danger', title: 'Delete from Clockify', onclick: () => deleteEntry(e) }, svgIcon(TRASH_ICON))));
}

function trackerList() {
  const t = state.tracker;
  const wrap = h('div', { id: 'tracker-list', class: (t.loading || t.refreshing) && t.entries ? 'is-loading' : '' });
  if (t.error) {
    wrap.append(card('Could not load your entries', t.error, h('button', { class: 'btn', onclick: () => loadEntries(t.page) }, 'Try again')));
    return wrap;
  }
  if (!t.entries) {
    wrap.append(h('div', { class: 'loading' }, h('div', { class: 'spinner' }), 'Loading your entries…'));
    return wrap;
  }
  if (!t.entries.length) wrap.append(card('No entries', t.page > 1 ? 'There are no older entries.' : 'Nothing is logged in Clockify yet.'));

  // Newest first, grouped by week (starting on your Clockify week start), then by day.
  const weeks = new Map();
  for (const e of t.entries) {
    const day = S.ymd(new Date(e.start));
    const wk = weekStart(day);
    if (!weeks.has(wk)) weeks.set(wk, new Map());
    const days = weeks.get(wk);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  }
  for (const [wk, days] of weeks) {
    wrap.append(h('div', { class: 'week-head' },
      h('h3', null, weekLabel(wk)),
      h('span', { class: 'muted' }, 'Week total', h('strong', null, S.fmtHM(sumMs([...days.values()].flat()))))));
    for (const [day, list] of days) {
      wrap.append(h('section', { class: 'card day-group' },
        h('div', { class: 'day-group-head' }, h('span', null, dayGroupLabel(day)), h('span', null, 'Total', h('strong', null, S.fmtHM(sumMs(list))))),
        list.map(entryRow)));
    }
  }

  const go = async (page) => { await loadEntries(page); const el = document.getElementById('tracker-list'); if (el) el.scrollIntoView({ block: 'start' }); };
  wrap.append(h('div', { class: 'pager' },
    h('button', { class: 'btn', disabled: t.page === 1 || t.loading, onclick: () => go(t.page - 1) }, '‹ Newer'),
    h('span', { class: 'muted' }, `Page ${t.page}`),
    h('button', { class: 'btn', disabled: !t.hasMore || t.loading, onclick: () => go(t.page + 1) }, 'Older ›')));
  return wrap;
}

function renderTracker(main) {
  const t = state.tracker;
  main.append(h('div', { class: 'tracker-head' },
    h('h1', null, 'Time tracker'),
    h('span', { class: 'muted' }, 'Add an entry by hand, or look back at what is in Clockify.'),
    state.settings.hasClockifyKey
      ? h('button', { class: 'btn', disabled: t.refreshing, title: 'Fetch your entries, projects, tasks and tags from Clockify again', onclick: refreshTracker },
        t.refreshing ? 'Refreshing…' : '↻ Refresh')
      : null));
  if (!state.settings.hasClockifyKey || !state.catalog) {
    main.append(card('Connect Clockify', state.catalogError || 'Add your Clockify API key in Settings to get started.',
      h('button', { class: 'btn primary', onclick: () => openSettings() }, 'Open Settings')));
    return;
  }
  if (!state.tracker.form) state.tracker.form = newManualForm();
  main.append(manualBar(), trackerList());
}

async function openTracker() {
  state.tab = 'tracker';
  render();
  if (state.catalog && !state.tracker.entries && !state.tracker.loading) await loadEntries(1);
  markReady();
}

// ---------- settings view ----------

function openSettings() {
  state.tab = 'settings';
  state.form = structuredClone(state.settings);
  state.detected = null;
  render();
  markReady();
}

function field(label, input, help) {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), input, help ? h('span', { class: 'help' }, help) : null);
}
const textIn = (obj, key, attrs = {}) => h('input', { type: 'text', value: obj[key] == null ? '' : obj[key], ...attrs, oninput: (e) => { obj[key] = e.target.value; } });
const numIn = (obj, key, attrs = {}) => h('input', { type: 'number', value: obj[key], ...attrs, oninput: (e) => { const v = parseFloat(e.target.value); if (!Number.isNaN(v)) obj[key] = v; } });
const checkIn = (obj, key, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: obj[key], onchange: (e) => { obj[key] = e.target.checked; } }), label);

function section(title, help, ...body) {
  return h('section', { class: 'card settings-section' }, h('h2', null, title), help ? h('p', { class: 'muted' }, help) : null, body);
}

const sameFolder = (a, b) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
const folderName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop();

// Excluded folders are mappings with ignore: true, so the planner drops everything inside them.
function excludeFolder(f, path) {
  const m = f.mappings.find((x) => sameFolder(x.path, path));
  if (m) m.ignore = true;
  else f.mappings.push({ path, projectId: '', taskId: '', ignore: true });
}

function mappingsTable(f) {
  const rows = f.mappings.map((m, i) => ({ m, i })).filter(({ m }) => !m.ignore);
  if (!rows.length) return h('p', { class: 'muted' }, 'No folders yet. Add one, or find them from your recent activity.');
  return h('table', { class: 'mappings' },
    h('thead', null, h('tr', null, h('th', null, 'Folder'), h('th', null, 'Clockify project'), h('th', null, 'Task'), h('th', null, ''))),
    h('tbody', null, rows.map(({ m, i }) => h('tr', null,
      h('td', { class: 'path', title: m.path }, m.path),
      h('td', null, projectSelect(m.projectId, (v) => { m.projectId = v; m.taskId = ''; render(); })),
      h('td', null, taskSelect(m.projectId, m.taskId, (v) => { m.taskId = v; }, 'Pick automatically')),
      h('td', { class: 'actions' },
        h('button', { class: 'link subtle', onclick: () => { m.ignore = true; render(); } }, 'Exclude'),
        h('button', { class: 'link danger', onclick: () => { f.mappings.splice(i, 1); render(); } }, 'Remove'))))));
}

const BAN_ICON = 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM4.2 4.2l7.6 7.6';

function excludedList(f) {
  const rows = f.mappings.map((m, i) => ({ m, i })).filter(({ m }) => m.ignore);
  if (!rows.length) return h('p', { class: 'muted' }, 'No folders are excluded.');
  return h('div', { class: 'excluded-list' }, rows.map(({ m, i }) => h('div', { class: 'excluded-row' },
    h('span', { class: 'ex-icon' }, svgIcon(BAN_ICON)),
    h('div', { class: 'path' }, h('strong', null, folderName(m.path)), h('span', { class: 'mono', title: m.path }, m.path)),
    h('button', { class: 'btn small', onclick: () => { f.mappings.splice(i, 1); render(); } }, 'Include again'))));
}

function detectedList(f) {
  if (!state.detected) return null;
  const mapped = new Set(f.mappings.map((m) => m.path.toLowerCase()));
  const list = state.detected.filter((d) => !mapped.has(d.path.toLowerCase()));
  if (!list.length) return h('p', { class: 'muted' }, 'Every folder you worked in during the last 30 days is already listed.');
  return h('div', { class: 'detected' }, h('h3', null, 'Folders from the last 30 days'),
    list.map((d) => {
      d.pick = d.pick !== undefined ? d.pick : d.suggestion ? d.suggestion.projectId : '';
      return h('div', { class: 'detected-row' },
        h('div', { class: 'path' }, h('strong', null, d.path.split(/[\\/]/).pop()), h('span', { class: 'muted small' }, ` ${d.path} · ${d.sources.join(', ')} · ${new Date(d.lastActive).toLocaleDateString('en-GB')}`)),
        projectSelect(d.pick, (v) => { d.pick = v; render(); }),
        h('button', { class: 'btn small', disabled: !d.pick, onclick: () => { f.mappings.push({ path: d.path, projectId: d.pick, taskId: '', ignore: false }); render(); } }, 'Add'),
        h('button', { class: 'btn small ghost', onclick: () => { excludeFolder(f, d.path); render(); } }, 'Exclude'));
    }));
}

function renderSettings(main) {
  const f = state.form;
  const s = state.settings;
  const c = state.catalog;
  const hours = Array.from({ length: 9 }, (_, i) => i);

  main.append(h('div', { class: 'settings-head' }, h('h1', null, 'Settings')));

  main.append(section('Clockify', null,
    field('API key', h('input', { type: 'password', value: f.clockify.apiKey, placeholder: s.hasClockifyKey ? 'Saved. Leave empty to keep it.' : 'Paste your API key',
      oninput: (e) => { f.clockify.apiKey = e.target.value.trim(); } }),
    'In Clockify: profile picture → Preferences → Advanced → Manage API keys. It is stored encrypted on this PC.'),
    c ? field('Workspace', h('select', { value: f.clockify.workspaceId, onchange: (e) => { f.clockify.workspaceId = e.target.value; } },
      c.workspaces.map((w) => h('option', { value: w.id }, w.name)))) : null,
    h('p', { class: state.catalogError ? 'error-text' : 'muted' }, state.catalogError ? state.catalogError : c ? `Connected as ${c.user.name}.` : 'Not connected yet.')));

  main.append(section('Waiting for tasks', 'Used to fill the day up to your target when there is not enough work to log.',
    h('div', { class: 'row' },
      field('Project', projectSelect(f.waiting.projectId, (v) => { f.waiting.projectId = v; f.waiting.taskId = ''; render(); })),
      field('Task', taskSelect(f.waiting.projectId, f.waiting.taskId, (v) => { f.waiting.taskId = v; })),
      field('Description', textIn(f.waiting, 'description')))));

  main.append(section('Tags', 'Put on new entries. You can still change them on each entry.',
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Work entries'), tagPicker(f.tags.work)),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Waiting for tasks'), tagPicker(f.tags.waiting)))));

  main.append(section('Your day', null,
    h('div', { class: 'row' },
      field('Daily target (hours)', numIn(f.day, 'targetHours', { step: 0.25, min: 0, max: 24 })),
      field('Minimum', numIn(f.day, 'minHours', { step: 0.25, min: 0, max: 24 })),
      field('Maximum', numIn(f.day, 'maxHours', { step: 0.25, min: 0, max: 24 })),
      field('Day starts at', h('select', { value: String(f.day.startHour), onchange: (e) => { f.day.startHour = Number(e.target.value); } },
        hours.map((x) => h('option', { value: String(x) }, `${S.pad(x)}:00`))), 'Work after midnight counts for the day before.'),
      field('Usual start time', timeIn(f.day.workStart, (v) => { f.day.workStart = v; }),
        'Where waiting goes on a day with no work.'))));

  main.append(section('How time is counted', 'Prompts and commits close together make one session.',
    h('div', { class: 'row' },
      field('New session after a pause of (min)', numIn(f.sessions, 'gapMinutes', { min: 5, max: 240 })),
      field('Time before the first prompt (min)', numIn(f.sessions, 'leadMinutes', { min: 0, max: 120 })),
      field('Time before a commit-only session (min)', numIn(f.sessions, 'commitLeadMinutes', { min: 0, max: 240 })),
      field('Time after the last event (min)', numIn(f.sessions, 'tailMinutes', { min: 0, max: 120 })))));

  main.append(section('Where to look', null,
    h('div', { class: 'row checks' },
      checkIn(f.sources, 'claude', 'Claude Code prompts'),
      checkIn(f.sources, 'cursor', 'Cursor prompts'),
      checkIn(f.sources, 'git', 'Git commits')),
    field('Your commit emails', h('input', { type: 'text', value: f.authorEmails.join(', '), placeholder: 'Taken from git config when empty',
      oninput: (e) => { f.authorEmails = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); } }),
    'Only commits by these emails count, plus the user.email of each repository.')));

  main.append(section('Project folders', 'Which Clockify project each folder belongs to.',
    mappingsTable(f),
    h('div', { class: 'row buttons' },
      h('button', { class: 'btn', onclick: async () => { const p = await api.pickFolder(); if (p) { f.mappings.push({ path: p, projectId: '', taskId: '', ignore: false }); render(); } } }, 'Add folder…'),
      h('button', { class: 'btn', onclick: async (e) => { e.target.disabled = true; e.target.textContent = 'Looking…'; try { state.detected = await api.detectFolders(); } catch (err) { toast(errMsg(err), 'error'); } render(); } }, 'Find folders from recent activity')),
    detectedList(f)));

  main.append(section('Excluded folders', 'Nothing from these folders, or from any folder inside them, shows on the Day page: no prompts, no commits, no entries.',
    excludedList(f),
    h('div', { class: 'row buttons' },
      h('button', { class: 'btn', onclick: async () => { const p = await api.pickFolder(); if (p) { excludeFolder(f, p); render(); } } }, 'Exclude a folder…'))));

  main.append(section('AI descriptions (Gemini)', 'Only commit subjects and the start of each prompt are sent, with anything that looks like a key or password removed. On the free tier, Google may use what you send to improve its products.',
    h('div', { class: 'row checks' },
      checkIn(f.ai, 'enabled', 'Use AI for descriptions and tasks'),
      checkIn(f.ai, 'autoDescribe', 'Write them automatically when a day opens')),
    h('div', { class: 'row' },
      field('Gemini API key', h('input', { type: 'password', value: f.ai.apiKey, placeholder: s.hasAiKey ? 'Saved. Leave empty to keep it.' : 'Free key from aistudio.google.com',
        oninput: (e) => { f.ai.apiKey = e.target.value.trim(); } })),
      field('Model', textIn(f.ai, 'model'), 'gemini-flash-latest follows Google’s newest Flash model.'),
      field('If it is busy, use', textIn(f.ai, 'fallbackModel'), 'Tried when the main model is overloaded or rate limited.'))));

  main.append(section('Reminder and startup', null,
    h('div', { class: 'row checks' },
      checkIn(f.reminder, 'enabled', 'Remind me to log my day at'),
      timeIn(f.reminder.time, (v) => { f.reminder.time = v; })),
    checkIn(f, 'openAtLogin', 'Start Workify when Windows starts (installed app only)')));

  main.append(h('div', { class: 'action-bar' },
    h('div', { class: 'left' }, h('span', { class: 'muted small' }, 'Changes apply after you save.')),
    h('div', { class: 'left' },
      h('button', { class: 'btn ghost', onclick: () => openSettings() }, 'Discard changes'),
      h('button', { class: 'btn primary', onclick: saveSettings }, 'Save settings'))));
}

async function saveSettings() {
  const f = state.form;
  if (f.day.minHours > f.day.maxHours) {
    toast('The minimum hours are more than the maximum.', 'error');
    return;
  }
  try {
    state.settings = await api.saveSettings(f);
    await loadCatalog();
    state.form = structuredClone(state.settings);
    state.plan = null;
    toast('Settings saved.');
    render();
  } catch (e) {
    toast(errMsg(e), 'error');
  }
}

// ---------- update bar ----------

const DOWNLOAD_ICON = 'M8 2.5v7.5M4.8 7L8 10.2L11.2 7M3 13h10';
let update = { state: 'idle' };

// The page's CSP blocks style attributes, so the width is set through the style object.
function progressBar(percent) {
  const fill = h('i');
  fill.style.width = `${percent}%`;
  return h('div', { class: 'update-progress' }, fill);
}

// Slides down from the top when GitHub has a newer version (see src/main/updater.js).
function renderUpdate() {
  const bar = $('#update');
  const u = update;
  const shown = ['available', 'downloading', 'installing', 'error'].includes(u.state);
  bar.classList.toggle('show', shown);
  bar.setAttribute('aria-hidden', shown ? 'false' : 'true');
  if (!shown) return; // keep the old content while it slides away

  const notes = u.notesUrl ? h('a', { href: u.notesUrl, target: '_blank', rel: 'noreferrer' }, 'What’s new') : null;
  const later = h('button', { class: 'btn', onclick: () => api.updateLater() }, 'Later');
  const go = (label) => h('button', { class: 'btn primary', onclick: () => api.downloadUpdate() }, label);
  let title;
  let sub;
  let actions = [];
  let progress = null;
  if (u.state === 'available') {
    title = 'A new version of Workify is ready';
    sub = [`Version ${u.version} · you have ${u.current}`, notes && ' · ', notes];
    actions = [later, go('Update now')];
  } else if (u.state === 'downloading') {
    title = `Downloading Workify ${u.version}…`;
    sub = `${u.percent || 0}% · you can keep working`;
    progress = progressBar(u.percent || 0);
  } else if (u.state === 'installing') {
    title = `Installing Workify ${u.version}`;
    sub = 'Workify will close and open again in a moment.';
    progress = progressBar(100);
  } else {
    title = 'The update could not be downloaded';
    sub = [u.message || 'Check your connection and try again.', ' · ',
      h('a', { href: u.notesUrl, target: '_blank', rel: 'noreferrer' }, 'Download it yourself')];
    actions = [later, go('Try again')];
  }
  bar.className = `update-bar show ${u.state}`;
  bar.replaceChildren(...[
    h('div', { class: 'update-icon' }, svgIcon(DOWNLOAD_ICON, 20)),
    h('div', { class: 'update-text' }, h('strong', null, title), h('span', null, sub), progress),
    actions.length ? h('div', { class: 'update-actions' }, actions) : null,
  ].filter(Boolean)); // replaceChildren would print a null as text
}

// ---------- shell ----------

function render() {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === state.tab);
  const main = $('#main');
  const scroll = main.scrollTop;
  main.replaceChildren();
  main.className = state.tab;
  if (state.tab === 'settings') renderSettings(main);
  else if (state.tab === 'tracker') renderTracker(main);
  else renderDay(main);
  main.scrollTop = scroll;
  requestAnimationFrame(() => document.querySelectorAll('textarea.desc-input').forEach(autoGrow));
}

function switchTab(tab) {
  if (tab === state.tab) return;
  if (tab === 'settings') openSettings();
  else if (tab === 'tracker') openTracker();
  else if (!state.plan) loadDay();
  else { state.tab = 'day'; render(); }
}

async function init() {
  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => switchTab(b.dataset.tab));
  // Close an open tag menu when clicking anywhere else.
  document.addEventListener('click', (e) => {
    for (const d of document.querySelectorAll('details.tag-picker[open]')) if (!d.contains(e.target)) d.open = false;
    // Popovers stop clicks inside them, so any click that gets here is outside.
    if (closePopovers()) render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && closePopovers()) render();
  });
  api.onNavigate((where) => {
    if (where === 'today') goToDate(S.logicalToday(state.settings.day.startHour));
  });
  api.onUpdate((u) => { update = u; renderUpdate(); });
  api.getUpdate().then((u) => { update = u; renderUpdate(); });
  state.settings = await api.getSettings();
  if (!state.date) state.date = S.logicalToday(state.settings.day.startHour);
  if (state.settings.hasClockifyKey) await loadCatalog();
  if (state.tab === 'settings') openSettings();
  else if (state.tab === 'tracker') await openTracker();
  else await loadDay();
}

init().catch((e) => {
  $('#main').replaceChildren(card('Workify could not start', errMsg(e)));
  markReady();
});
