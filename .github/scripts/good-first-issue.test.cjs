const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

// Run the inline action with no token, checkout, or network access.
function workflow(name) {
  const source = readFileSync(join(__dirname, '../workflows', name + '.yml'), 'utf8');
  const script = source.match(/^          script: \|\n((?: {12}.*\n|\n)+)/m)[1];
  return (github, context) => vm.runInNewContext(`(async () => {\n${script}\n})()`, { github, context });
}

const commands = workflow('assign-good-first-issue');
const sweep = workflow('good-first-issue-inactivity');
const user = { login: 'test-user', id: 42 };
const labels = [{ name: 'good first issue' }];
const repo = { owner: 'test-org', repo: 'example' };
const bot = { __typename: 'Bot', login: 'github-actions' };
const ago = days => new Date(Date.now() - days * 86400000).toISOString();

async function command(body, changes = {}) {
  const issue = { state: 'open', locked: false, labels, assignees: [user], ...changes };
  const writes = [];
  const issues = {
    get: async () => ({ data: issue }),
    checkUserCanBeAssignedToIssue: async () => ({ status: 204 }),
    addAssignees: async ({ assignees }) => {
      writes.push(['add', ...assignees]);
      return { data: { assignees: [user] } };
    },
    removeAssignees: async ({ assignees }) => writes.push(['remove', ...assignees]),
  };
  await commands({ rest: { issues } }, { repo, issue: { number: 1 }, payload: { comment: { body, user } } });
  return writes;
}

test('release only the commenter by stable ID, even with a renamed account and co-assignee', async () => {
  const assignees = [{ ...user, login: 'renamed' }, { id: 73, login: 'other' }];
  assert.deepEqual(await command('/unassign', { assignees }), [['remove', 'renamed']]);
  assert.deepEqual(await command('/unassign', { assignees: [assignees[1]] }), []);
  assert.deepEqual(await command('/assign', { assignees: [] }), [['add', user.login]]);
  assert.deepEqual(await command('/assign'), []);
});

test('reject nonliteral commands and stale events after eligibility changes', async () => {
  for (const value of ['/UNASSIGN', '/unassign @other', '/unassign\n', '/assign please']) {
    assert.deepEqual(await command(value), []);
  }
  for (const changes of [{ state: 'closed' }, { locked: true }, { labels: [] }, { pull_request: {} }]) {
    assert.deepEqual(await command('/unassign', changes), []);
    assert.deepEqual(await command('/assign', { ...changes, assignees: [] }), []);
  }
});

const claim = { id: 'assignment-1', actor: bot, assignee: user, createdAt: ago(30) };
async function check(days, last, changes = {}) {
  const writes = [];
  const issue = {
    state: 'OPEN', locked: false, updatedAt: ago(days), labels: { nodes: labels },
    assignees: { totalCount: 1, nodes: [user] }, closedByPullRequestsReferences: { totalCount: 0 },
    timelineItems: { nodes: [claim] }, comments: { nodes: last ? [last] : [] }, ...changes,
  };
  const issues = {
    createComment: async ({ body }) => writes.push(body),
    removeAssignees: async ({ assignees }) => writes.push(['remove', ...assignees]),
  };
  await sweep({
    rest: { issues },
    paginate: async () => [{ number: 1, assignees: [user], updated_at: ago(30) }],
    graphql: async () => ({ repository: { issue } }),
  }, { repo });
  return writes;
}

test('one reminder after 14 days, then at least 7 quiet days before release', async () => {
  assert.deepEqual(await check(13), []);
  const [body] = await check(14);
  assert.match(body, /@test-user/);
  const time = ago(7);
  const reminder = { author: bot, body, createdAt: time, updatedAt: time };
  assert.deepEqual(await check(6, reminder), []);
  assert.deepEqual(await check(7, reminder), [['remove', user.login]]);
  assert.deepEqual(await check(7, { ...reminder, author: user }), []);
  assert.deepEqual(await check(7, { ...reminder, body: 'Working on it', author: user }), []);
  assert.deepEqual(await check(7, reminder, { timelineItems: { nodes: [{ ...claim, id: 'new' }] } }), []);
  assert.deepEqual(await check(7, reminder, { closedByPullRequestsReferences: { totalCount: 1 } }), []);
});

test('skip manual, changed, shared and ineligible assignments on the live read', async () => {
  for (const changes of [
    { timelineItems: { nodes: [{ ...claim, actor: user }] } }, { timelineItems: { nodes: [] } },
    { timelineItems: { nodes: [{ ...claim, assignee: { id: 73 } }] } },
    { assignees: { totalCount: 2 } }, { assignees: { totalCount: 0 } },
    { closedByPullRequestsReferences: { totalCount: 1 } }, { labels: { nodes: [] } },
    { state: 'CLOSED' }, { locked: true }, { updatedAt: ago(1) },
  ]) assert.deepEqual(await check(20, null, changes), []);
});
