import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const tracker = fileURLToPath(new URL('./track.mjs', import.meta.url));
const fakeGh = `#!/usr/bin/env node
const {appendFileSync} = require('node:fs');
const args = process.argv.slice(2);
const path = args[3];
const repo = 'repos/example/example/';
const scenario = process.env.ROADMAP_TEST_SCENARIO;
const checkpoint = {
  id: 100, user: {login: 'github-actions[bot]'}, body: '<!-- roadmap-tracking:10:close:11 -->',
};
appendFileSync(process.env.ROADMAP_TEST_REQUESTS, JSON.stringify(args) + '\\n');

if (path === repo + 'issues/10/comments?per_page=100') {
  console.log(JSON.stringify([[checkpoint]]));
} else if (path === 'graphql') {
  const totalCount = Number(scenario === 'new-closing-link');
  console.log(JSON.stringify({data: {repository: {pullRequest: {closingIssuesReferences: {totalCount}}}}}));
} else if (path === repo + 'issues/11') {
  console.log(JSON.stringify({state: 'open', labels: [], sub_issues_summary: {total: 0}}));
} else if (path === repo + 'issues/11/comments?per_page=100') {
  console.log('[[]]');
} else if (path === repo + 'issues/11/parent') {
  console.error(scenario === 'no-parent' ? 'gh: Not Found (HTTP 404)' : 'gh: Service Unavailable (HTTP 503)');
  process.exitCode = 1;
} else if (path === repo + 'issues/comments/100' && args.includes('PATCH')) {
  console.log('{}');
} else {
  console.error('Unexpected request:', args);
  process.exitCode = 2;
}
`;

function runTracker(context, scenario, mode = 'apply') {
  const directory = mkdtempSync(join(tmpdir(), 'roadmap-track-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  const event = join(directory, 'event.json');
  const requests = join(directory, 'requests.jsonl');
  writeFileSync(join(directory, 'gh'), fakeGh, {mode: 0o755});
  writeFileSync(event, JSON.stringify({
    pull_request: {number: 10},
    repository: {owner: {login: 'example'}, name: 'example'},
  }));
  const result = spawnSync(process.execPath, [tracker], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      PATH: directory + delimiter + process.env.PATH,
      GITHUB_EVENT_PATH: event,
      GITHUB_REPOSITORY: 'example/example',
      GITHUB_STEP_SUMMARY: join(directory, 'summary'),
      ROADMAP_TRACKING_MODE: mode,
      ROADMAP_TEST_REQUESTS: requests,
      ROADMAP_TEST_SCENARIO: scenario,
    },
  });
  const calls = readFileSync(requests, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const writes = calls.filter((args) => args.includes('--method'));
  return {result, calls, writes};
}

test('finishes the checkpoint if the issue no longer has a parent', (context) => {
  const {result, writes} = runTracker(context, 'no-parent');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][3], 'repos/example/example/issues/comments/100');
  assert.match(writes[0].at(-1), /:done -->[\s\S]+The target changed/);
});

test('leaves the checkpoint pending when the parent lookup temporarily fails', (context) => {
  const {result, writes} = runTracker(context, 'parent-unavailable');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HTTP 503/);
  assert.deepEqual(writes, []);
});

test('an explicit closing link takes precedence over a pending checkpoint', (context) => {
  const {result, calls, writes} = runTracker(context, 'new-closing-link');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 3);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][3], 'repos/example/example/issues/comments/100');
  assert.match(writes[0].at(-1), /:done -->[\s\S]+GitHub is already tracking/);
});

test('report mode leaves a pending checkpoint untouched', (context) => {
  const {result, writes} = runTracker(context, 'new-closing-link', 'report');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GitHub is already tracking/);
  assert.deepEqual(writes, []);
});
