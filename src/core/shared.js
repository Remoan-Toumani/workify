// Date and time helpers shared by the main process (require) and the renderer (<script>).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shared = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const MIN = 60000;
  const HOUR = 60 * MIN;

  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function parseYmd(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return { y, m, d };
  }

  // The logical day `dateStr` runs from startHour that day to startHour the next day (local time).
  function dayWindow(dateStr, startHour) {
    const { y, m, d } = parseYmd(dateStr);
    return {
      from: new Date(y, m - 1, d, startHour).getTime(),
      to: new Date(y, m - 1, d + 1, startHour).getTime(),
    };
  }

  function logicalToday(startHour, now = new Date()) {
    const d = new Date(now);
    if (d.getHours() < startHour) d.setDate(d.getDate() - 1);
    return ymd(d);
  }

  function addDays(dateStr, n) {
    const { y, m, d } = parseYmd(dateStr);
    return ymd(new Date(y, m - 1, d + n));
  }

  // "HH:MM" on logical day dateStr. Times before startHour belong to the next calendar day.
  function atTime(dateStr, hhmm, startHour) {
    const { y, m, d } = parseYmd(dateStr);
    const [hh, mm] = String(hhmm).split(':').map(Number);
    return new Date(y, m - 1, d + (hh < startHour ? 1 : 0), hh, mm || 0).getTime();
  }

  function hhmm(ms) {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtDur(ms) {
    const total = Math.round(Math.max(0, ms) / MIN);
    const h = Math.floor(total / 60);
    const m = total % 60;
    return h ? `${h}h ${pad(m)}m` : `${m}m`;
  }

  // "1:30" style, as Clockify shows durations.
  function fmtHM(ms) {
    if (!(ms > 0)) return '0:00';
    const total = Math.round(ms / MIN);
    return `${Math.floor(total / 60)}:${pad(total % 60)}`;
  }

  // Durations as typed: 1:30, 1.5 or 1,5 (hours), 1h30, 1h 30m, 90m.
  // A bare whole number up to 24 means hours, above that minutes. Returns minutes, or null.
  function parseDuration(v) {
    const s = String(v).trim().toLowerCase().replace(',', '.');
    let m;
    let min = null;
    if ((m = s.match(/^(\d{1,2}):(\d{2})$/))) min = Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
    else if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+)\s*(?:m|min)?)?$/))) min = Number(m[1]) * 60 + Number(m[2] || 0);
    else if ((m = s.match(/^(\d+)\s*(?:m|min)$/))) min = Number(m[1]);
    else if (/^\d+(?:\.\d+)?$/.test(s)) min = s.includes('.') || Number(s) <= 24 ? Number(s) * 60 : Number(s);
    if (min == null) return null;
    min = Math.round(min);
    return min > 0 && min <= 24 * 60 ? min : null;
  }

  const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

  // Where "waiting for tasks" goes: right after the last block, or before the first one
  // if that would run past the end of the day. Returns need (ms) and start/end (null if none).
  function placeWaiting({ blocks, targetMs, window, defaultStart }) {
    const used = blocks.reduce((sum, b) => sum + (b.end - b.start), 0);
    const need = Math.round((targetMs - used) / MIN) * MIN;
    if (need < 5 * MIN) return { need: Math.max(0, need), start: null, end: null };
    let start = blocks.length ? Math.max(...blocks.map((b) => b.end)) : Math.max(defaultStart, window.from);
    let end = start + need;
    if (end > window.to) {
      end = blocks.length ? Math.min(...blocks.map((b) => b.start)) : window.to;
      start = Math.max(window.from, end - need);
    }
    return { need, start, end };
  }

  // Moves blocks later, keeping their lengths, until none overlaps another block or a fixed
  // one (an entry already in Clockify). Blocks are placed in start order, each at the first
  // free time from its own start. Returns the new { start, end } of each block, in input order.
  function removeOverlaps({ blocks, fixed = [] }) {
    const taken = fixed.map((f) => ({ start: f.start, end: f.end }));
    const out = blocks.map((b) => ({ start: b.start, end: b.end }));
    const order = out.map((_, i) => i).sort((a, b) => out[a].start - out[b].start || a - b);
    for (const i of order) {
      const len = out[i].end - out[i].start;
      let start = out[i].start;
      for (let moved = true; moved;) {
        moved = false;
        for (const t of taken) {
          if (start < t.end && start + len > t.start) {
            start = t.end;
            moved = true;
          }
        }
      }
      out[i] = { start, end: start + len };
      taken.push(out[i]);
    }
    return out;
  }

  return { MIN, HOUR, pad, ymd, dayWindow, logicalToday, addDays, atTime, hhmm, fmtDur, fmtHM, parseDuration, overlap, placeWaiting, removeOverlaps };
});
