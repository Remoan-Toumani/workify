'use strict';

// Default settings. Saved settings are deep-merged over these, so new keys
// added here show up for existing users automatically.
module.exports = {
  clockify: { apiKey: '', baseUrl: 'https://api.clockify.me/api/v1', workspaceId: '' },
  ai: { enabled: true, apiKey: '', model: 'gemini-flash-latest', fallbackModel: 'gemini-flash-lite-latest', autoDescribe: true },
  day: {
    startHour: 5, // a "day" runs from 05:00 to 05:00, so late-night work counts for the evening before
    targetHours: 7.25,
    minHours: 7,
    maxHours: 7.5,
    workStart: '10:00', // where "waiting for tasks" goes on a day with no activity
  },
  sessions: {
    gapMinutes: 45, // a pause longer than this starts a new session
    leadMinutes: 10, // time before the first prompt of a session
    commitLeadMinutes: 30, // time before a session that starts with a commit
    tailMinutes: 10, // time after the last event of a session
    minMinutes: 15,
    roundMinutes: 5,
  },
  waiting: { projectId: '', taskId: '', description: 'waiting for tasks' },
  tags: { work: [], waiting: [], learned: false }, // learned from your history the first time Clockify loads
  sources: { claude: true, cursor: true, git: true },
  authorEmails: [],
  mappings: [], // { path, projectId, taskId ('' = pick automatically), ignore }. Billable follows the project.
  reminder: { enabled: true, time: '18:00' },
  openAtLogin: false,
};
