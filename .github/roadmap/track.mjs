import {appendFileSync, readFileSync} from 'node:fs';
import {api, findIssue, issue, pages, parentIssue, repository, roadmap} from './github.mjs';
import {classify, singleIssueReference} from './decision.mjs';

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH));
const pr = event.pull_request;
const mode = process.env.ROADMAP_TRACKING_MODE;
const bot = 'github-actions[bot]';
const marker = `<!-- roadmap-tracking:${pr.number}`;
const repoPath = `repos/${repository}`;
const prUrl = `https://github.com/${repository}/pull/${pr.number}`;
const ownComment = (comment) => comment.user?.login === bot &&
  (comment.body?.startsWith(`${marker}:`) || comment.body?.startsWith(`${marker} -->`));

function report(message) {
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

function write(path, method, fields) {
  return api(`${repoPath}/${path}`, ['--method', method, ...Object.entries(fields).flatMap(([key, value]) =>
    [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`])]);
}

function pullRequestReferences() {
  const {data} = api('graphql', [
    '-f', `query=query($owner: String!, $repo: String!, $pr: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $pr) {
          body
          bodyHTML
          closingIssuesReferences(first: 1) { totalCount }
        }
      }
    }`,
    '-f', `owner=${event.repository.owner.login}`, '-f', `repo=${event.repository.name}`, '-F', `pr=${pr.number}`,
  ]);
  return data.repository.pullRequest;
}

const isEpic = (item) => item.labels.some(({name}) => ['epic', 'initiative'].includes(name));
const isLeaf = (item) => item.sub_issues_summary?.total === 0 && !isEpic(item);
const canLink = (item) => item?.state === 'open' && !item.locked && !item.pull_request;
const roadmapNumbers = new Set(roadmap.flatMap(({items}) => items.map(({issue: number}) => number)));
const summarize = (item, bodyLimit = 0) => ({
  number: item.number,
  title: item.title,
  state: item.state,
  ...(bodyLimit && {body: item.body?.slice(0, bodyLimit) ?? ''}),
});

function collectContext() {
  const body = pr.body ?? '';
  const changedFiles = pr.changed_files ?? api(`${repoPath}/pulls/${pr.number}`).changed_files;
  if (body.length > 6000 || changedFiles > 100) return null;
  const files = api(`${repoPath}/pulls/${pr.number}/files?per_page=100`).map(({filename}) => filename);
  if (!files.length || files.length !== changedFiles) return null;

  const open = pages('issues?state=open&per_page=100').filter((item) => !item.pull_request);
  if (open.length > 1000) return null;

  const allIssues = new Map(open.map((item) => [item.number, summarize(item)]));
  const epics = open.filter((item) => roadmapNumbers.has(item.number) && isEpic(item));
  for (const epic of epics) {
    for (const child of pages(`issues/${epic.number}/sub_issues?per_page=100`)) {
      if (child.repository_url !== `https://api.github.com/${repoPath}`) continue;
      allIssues.set(child.number, {
        ...summarize(child, 900),
        epic: epic.number,
        canClose: !roadmapNumbers.has(child.number) && isLeaf(child) && !child.locked,
      });
    }
  }
  return {
    pr: {title: pr.title, body, files},
    issues: [...allIssues.values()],
    epics: epics.map((epic) => summarize(epic, 900)),
  };
}

function explicitIssue({body, bodyHTML}) {
  // Use rendered links only when GitHub still has the description from the merge event.
  if (body !== (pr.body ?? '') || !bodyHTML) return null;
  const target = singleIssueReference(bodyHTML, repository);
  if (target === null) return null;
  const item = findIssue(target);
  return canLink(item) ? item : null;
}

async function decide(item, azureConfigured) {
  const link = item && {action: 'link', target: item.number};
  if (!azureConfigured || (item && !isLeaf(item))) return link;

  try {
    const context = collectContext();
    if (!context || (item && !context.issues.some((issue) => issue.number === item.number && issue.canClose))) {
      return link;
    }
    const decision = await classify(context, process.env);
    if (!link || (decision?.action === 'close' && decision.target === item.number)) return decision;
  } catch (error) {
    if (!link) throw error;
    report('Optional roadmap classification failed. Using the explicit issue link.');
  }
  return link;
}

function apply({action, target}) {
  const item = issue(target);
  if (action === 'create') {
    // Match the bot’s marker across both states so a retry resumes the same issue.
    const created = pages(`issues?state=all&creator=${encodeURIComponent(bot)}&since=${encodeURIComponent(pr.merged_at)}&per_page=100`)
      .find((candidate) => !candidate.pull_request && candidate.user?.login === bot &&
        candidate.body?.startsWith(`${marker} -->`));
    if (!created && (item.state !== 'open' || !isEpic(item) || !roadmapNumbers.has(target))) return null;
    const tracked = created ?? write('issues', 'POST', {
      title: `Shipped in PR #${pr.number}: ${pr.title.replace(/\s+/g, ' ')}`.slice(0, 240),
      body: `${marker} -->\n\nRoadmap work delivered by ${prUrl}.`,
      parent_issue_id: item.id,
    });
    if (tracked.state === 'open') {
      write(`issues/${tracked.number}`, 'PATCH', {state: 'closed', state_reason: 'completed'});
    }
    return tracked.number;
  }

  const linked = pages(`issues/${target}/comments?per_page=100`).some(ownComment);
  if (item.state !== 'open') return linked ? target : null;
  if (!canLink(item)) return null;
  if (action === 'close') {
    if (!isLeaf(item) || roadmapNumbers.has(target)) return null;
    const parent = parentIssue(target);
    if (!parent || !roadmapNumbers.has(parent.number) || !isEpic(parent) ||
        parent.repository_url !== item.repository_url || parent.state !== 'open') return null;
  }
  if (!linked) {
    const relation = action === 'close' ? 'Completed by' : 'Related work in';
    write(`issues/${target}/comments`, 'POST', {body: `${marker} -->\n\n${relation} ${prUrl}.`});
  }
  if (action === 'close') write(`issues/${target}`, 'PATCH', {state: 'closed', state_reason: 'completed'});
  return target;
}

function finishCheckpoint(checkpoint, message) {
  write(`issues/comments/${checkpoint.id}`, 'PATCH', {body: `${marker}:done -->\n\n${message}`});
}

async function main() {
  if (!['report', 'apply'].includes(mode)) return report('Roadmap tracking is disabled.');
  report(`Roadmap tracking mode: ${mode}.`);
  const checkpoint = pages(`issues/${pr.number}/comments?per_page=100`).find(ownComment);
  if (checkpoint?.body.startsWith(`${marker}:done`)) return report('This pull request was already processed.');
  const references = pullRequestReferences();
  if (references.closingIssuesReferences.totalCount > 0) {
    const message = 'GitHub is already tracking an issue this pull request closes.';
    if (mode === 'apply' && checkpoint) finishCheckpoint(checkpoint, message);
    return report(message);
  }

  let decision;
  if (checkpoint) {
    const match = checkpoint.body.match(/^<!-- roadmap-tracking:\d+:(close|link|create):(\d+) -->/);
    if (!match) throw new Error('Unrecognized roadmap tracking checkpoint.');
    decision = {action: match[1], target: Number(match[2])};
  } else {
    const item = explicitIssue(references);
    const azureConfigured = ['ENDPOINT', 'DEPLOYMENT', 'API_VERSION', 'API_KEY']
      .every((key) => process.env[`AZURE_OPENAI_${key}`]);
    if (!item && !azureConfigured) return report('Azure OpenAI is not configured.');
    decision = await decide(item, azureConfigured);
  }

  if (!decision) return report('No confident roadmap update.');
  report(`Roadmap decision (${mode}): ${decision.action} #${decision.target}.`);
  if (mode !== 'apply') return;

  const {action, target} = decision;
  const plan = checkpoint ?? write(`issues/${pr.number}/comments`, 'POST', {
    body: `${marker}:${action}:${target} -->\n\nRoadmap tracking is in progress.`,
  });
  const number = apply(decision);
  finishCheckpoint(plan, number ? `Tracked roadmap work in #${number}.` : 'The target changed before the update could be applied.');
}

await main();
