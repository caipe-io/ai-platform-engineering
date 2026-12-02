import {writeFileSync} from 'node:fs';
import {api, issue, repository, roadmap} from './github.mjs';

const issues = {};
const milestones = {};
for (const group of roadmap) {
  if (group.milestone) {
    milestones[group.milestone] = api(`repos/${repository}/milestones/${group.milestone}`).due_on;
  }
  for (const item of group.items) {
    const summary = issue(item.issue).sub_issues_summary;
    if (summary) issues[item.issue] = {total: summary.total, completed: summary.completed};
  }
}
writeFileSync(new URL('../../docs/src/roadmap/roadmap-progress.json', import.meta.url),
  JSON.stringify({issues, milestones}, null, 2) + '\n');
