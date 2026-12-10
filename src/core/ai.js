'use strict';
const { oneLine } = require('./util');

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';

async function gemini({ apiKey, model, prompt }) {
  const res = await fetch(`${GEMINI}/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error.message; } catch { /* keep raw text */ }
    const err = new Error(`Gemini ${res.status} (${model}): ${String(msg).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const data = JSON.parse(text);
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const out = parts.map((p) => p.text || '').join('').replace(/^```(?:json)?\s*|\s*```$/g, '');
  return JSON.parse(out);
}

const RETRYABLE = new Set([429, 500, 503, 504]);

// Tries each model twice; moves on to the next one when a model is busy, rate limited
// or unknown. A bad key or a bad request (400, 401, 403) stops right away.
async function generate({ apiKey, models, prompt }) {
  let lastErr = null;
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return { model, answer: await gemini({ apiKey, model, prompt }) };
      } catch (err) {
        lastErr = err;
        if (err.status === 404) break;
        if (err.status && !RETRYABLE.has(err.status)) throw err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastErr;
}

// Recent descriptions the user wrote, so the AI matches their style.
function styleExamples(catalog) {
  const seen = new Set();
  for (const e of catalog.recent) {
    if (e.billable && e.description && !/waiting/i.test(e.description)) seen.add(oneLine(e.description, 120));
  }
  return [...seen].slice(0, 15);
}

/**
 * Writes a description for each work draft and, where the task is not fixed by a
 * folder mapping, picks a task. Only redacted prompt text and commit subjects are sent.
 */
async function describeDrafts({ drafts, catalog, settings }) {
  if (!settings.ai.enabled) throw new Error('AI descriptions are turned off in Settings.');
  if (!settings.ai.apiKey) throw new Error('Add a Gemini API key in Settings to write descriptions with AI.');
  const projects = new Map(catalog.projects.map((p) => [p.id, p]));
  const work = drafts.filter((d) => d.kind === 'work' && d.evidence);
  if (!work.length) return { model: settings.ai.model, results: [] };

  const items = work.map((d, i) => {
    const p = projects.get(d.projectId);
    return {
      i,
      project: p ? p.name : d.folderName,
      minutes: Math.round((d.end - d.start) / 60000),
      tasks: d.autoTask && p ? p.tasks.filter((t) => t.status !== 'DONE').map((t) => ({ id: t.id, name: t.name })) : undefined,
      prompts: d.evidence.prompts.slice(0, 25).map((x) => x.text.slice(0, 220)),
      commits: d.evidence.commits.slice(0, 25).map((x) => x.text),
    };
  });

  const examples = styleExamples(catalog);
  const prompt = [
    'You fill in Clockify time entries for a software developer.',
    'For each work session below, write ONE short description in English (4 to 14 words) of the work that was done,',
    'based only on its commits and prompts. Prompts may be in Arabic; always answer in English.',
    'Describe the feature or fix, not the conversation. No file paths, no secrets, no quotes, no trailing period.',
    'If a session has a "tasks" list, pick the taskId that best fits the work, or null if none fits.',
    'Reply with JSON only: [{"i": number, "description": string, "taskId": string | null}]',
    examples.length ? '\nThe developer writes descriptions like these:\n' + examples.map((e) => `- ${e}`).join('\n') : '',
    '\nSessions:\n' + JSON.stringify(items),
  ].join('\n');

  const models = [...new Set([settings.ai.model, settings.ai.fallbackModel].filter(Boolean))];
  const { model, answer } = await generate({ apiKey: settings.ai.apiKey, models, prompt });
  const list = Array.isArray(answer) ? answer : [];
  const results = work.map((d, i) => {
    const r = list.find((x) => x && Number(x.i) === i) || {};
    const valid = items[i].tasks && items[i].tasks.some((t) => t.id === r.taskId);
    return { id: d.id, description: r.description ? oneLine(r.description, 200) : null, taskId: valid ? r.taskId : null };
  });
  return { model, results };
}

module.exports = { describeDrafts };
