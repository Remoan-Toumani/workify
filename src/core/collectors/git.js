'use strict';
const { execFile, execFileSync } = require('child_process');
const path = require('path');
const { normPath, areasOf } = require('../util');

const topCache = new Map();

// Repository root of dir, or null if dir is not inside a git repo (or no longer exists).
// A worktree resolves to its main repository, so its work counts for the same project.
function gitTop(dir) {
  const k = String(dir).toLowerCase();
  if (topCache.has(k)) return topCache.get(k);
  let top = null;
  try {
    const [toplevel, commonDir] = execFileSync('git', ['-C', normPath(dir), 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim().split(/\r?\n/);
    if (commonDir && path.basename(commonDir) === '.git') top = normPath(path.dirname(commonDir));
    else if (toplevel) top = normPath(toplevel);
  } catch { /* not a repo */ }
  topCache.set(k, top);
  return top;
}

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) =>
      err ? reject(err) : resolve(out));
  });
}

async function myEmails(repo, extra) {
  const set = new Set(extra.map((e) => e.trim().toLowerCase()).filter(Boolean));
  try {
    const e = (await git(['config', 'user.email'], repo)).trim().toLowerCase();
    if (e) set.add(e);
  } catch { /* no email configured */ }
  return set;
}

// The commits `git stash` makes ("index on main: 1a2b3c4 …"), which are not work of their own.
const STASH_SUBJECT = /^(WIP on|index on|untracked files on) [^:]+: [0-9a-f]{7,} /;

// Your own commits (all branches, no merges, no stashes) between from and to, by author time.
async function collectGit({ repos, from, to, authors = [] }) {
  const events = [];
  const warnings = [];
  const DAY = 24 * 3600 * 1000;
  for (const repo of repos) {
    try {
      const mine = await myEmails(repo, authors);
      // --since/--until use committer time; widen them and filter on author time below.
      const log = await git([
        '-c', 'core.quotepath=false', 'log', '--exclude=refs/stash', '--all', '--no-merges', '--name-only',
        `--since=${new Date(from - DAY).toISOString()}`, `--until=${new Date(to + DAY).toISOString()}`,
        // Each commit: a record mark, its fields, then the files it changed, one per line.
        '--pretty=format:%x1e%H%x1f%at%x1f%ae%x1f%s%x1f',
      ], repo);
      const seen = new Set();
      for (const rec of log.split('\x1e')) {
        const [hash, at, email, subject, files = ''] = rec.replace(/^\s+/, '').split('\x1f');
        if (!hash || !subject || STASH_SUBJECT.test(subject)) continue;
        const time = Number(at) * 1000;
        if (!(time >= from && time < to)) continue;
        if (mine.size && !mine.has((email || '').toLowerCase())) continue;
        const k = `${at}|${subject}`; // the same commit cherry-picked or rebased onto another branch
        if (seen.has(k)) continue;
        seen.add(k);
        // The folders it changed show which part of the product it is about (used to pick the task).
        events.push({ time, source: 'git', kind: 'commit', text: subject, cwd: repo, hash: hash.slice(0, 8), areas: areasOf(files.split('\n')) });
      }
    } catch (err) {
      warnings.push(`git log failed in ${repo}: ${String(err.message).split('\n')[0]}`);
    }
  }
  return { events, warnings };
}

module.exports = { gitTop, collectGit };
