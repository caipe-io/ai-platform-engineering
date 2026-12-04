import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {roadmap} from './github.mjs';

const tracker = fileURLToPath(new URL('./track.mjs', import.meta.url));
const epicNumber = roadmap.find(({items}) => items.length).items[0].issue;
const fakeAzure = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (_url, request) => {
  const {messages} = JSON.parse(request.body);
  const {issues} = JSON.parse(messages[1].content);
  if (!issues.some(({number, canClose}) => number === 11 && canClose)) {
    throw new Error('Missing eligible leaf in classifier context.');
  }
  console.log('Test classifier received eligible leaf.');
  if (process.env.ROADMAP_TEST_SCENARIO !== 'classifier-close') return new Response(null, {status: 503});
  return Response.json({choices: [{
    finish_reason: 'stop',
    message: {content: JSON.stringify({
      action: 'close', confidence: 'high', target: 11, evidence: 'First increment of ',
    })},
  }]});
};
`)}`;
const fakeGh = `#!/usr/bin/env node
const {appendFileSync} = require('node:fs');
const args = process.argv.slice(2);
const path = args[3];
const repo = 'repos/example/example/';
const scenario = process.env.ROADMAP_TEST_SCENARIO;
const issueUrl = 'https://github.com/example/example/issues/11';
const body = 'First increment of [' + issueUrl + '](' + issueUrl + ').';
const classifier = scenario.startsWith('classifier-') || scenario === 'context-unavailable';
const explicit = classifier || ['explicit', 'edited', 'missing', 'closed', 'locked', 'pull-request'].includes(scenario);
const repository_url = 'https://api.github.com/repos/example/example';
const epic = {number: ${epicNumber}, state: 'open', labels: [{name: 'epic'}], repository_url};
const leaf = {number: 11, state: 'open', labels: [], sub_issues_summary: {total: 0}, repository_url};
const checkpoint = {
  id: 100, user: {login: 'github-actions[bot]'}, body: '<!-- roadmap-tracking:10:close:11 -->',
};
appendFileSync(process.env.ROADMAP_TEST_REQUESTS, JSON.stringify(args) + '\\n');

if (path === repo + 'issues/10/comments' && args.includes('POST')) {
  console.log(JSON.stringify(checkpoint));
} else if (path === repo + 'issues/10/comments?per_page=100') {
  console.log(JSON.stringify([explicit ? [] : [checkpoint]]));
} else if (path === 'graphql') {
  const totalCount = Number(scenario === 'new-closing-link');
  const pullRequest = {
    body: scenario === 'edited' ? 'Edited after merge' : body,
    bodyHTML: scenario === 'classifier-no-reference' ? '<p>Unlinked work.</p>' :
      '<p>First increment of <a href="' + issueUrl + '">' + issueUrl + '</a>.</p>',
    closingIssuesReferences: {totalCount},
  };
  console.log(JSON.stringify({data: {repository: {pullRequest}}}));
} else if (path === repo + 'issues/11' && args.includes('PATCH')) {
  console.log('{}');
} else if (path === repo + 'issues/11') {
  if (scenario === 'missing') {
    console.error('gh: Not Found (HTTP 404)');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({
      ...leaf, state: scenario === 'closed' ? 'closed' : 'open',
      locked: scenario === 'locked', pull_request: scenario === 'pull-request' ? {} : undefined,
      labels: explicit && !classifier ? [{name: 'epic'}] : [],
    }));
  }
} else if (path === repo + 'issues/11/comments?per_page=100') {
  console.log('[[]]');
} else if (path === repo + 'issues/11/comments' && args.includes('POST')) {
  console.log('{}');
} else if (path === repo + 'issues/11/parent') {
  if (scenario === 'classifier-close') {
    console.log(JSON.stringify(epic));
  } else {
    console.error(scenario === 'no-parent' ? 'gh: Not Found (HTTP 404)' : 'gh: Service Unavailable (HTTP 503)');
    process.exitCode = 1;
  }
} else if (path === repo + 'pulls/10/files?per_page=100') {
  if (scenario === 'context-unavailable') {
    console.error('gh: Service Unavailable (HTTP 503)');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify([{filename: 'example.mjs'}]));
  }
} else if (path === repo + 'issues?state=open&per_page=100') {
  console.log(JSON.stringify([[epic]]));
} else if (path === repo + 'issues/' + epic.number + '/sub_issues?per_page=100') {
  console.log(JSON.stringify([[leaf]]));
} else if (path === repo + 'issues/comments/100' && args.includes('PATCH')) {
  console.log('{}');
} else {
  console.error('Unexpected request:', args);
  process.exitCode = 2;
}
`;

function runTracker(context, scenario, mode = 'apply') {
  const classifier = scenario.startsWith('classifier-') || scenario === 'context-unavailable';
  const directory = mkdtempSync(join(tmpdir(), 'roadmap-track-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  const event = join(directory, 'event.json');
  const requests = join(directory, 'requests.jsonl');
  writeFileSync(join(directory, 'gh'), fakeGh, {mode: 0o755});
  writeFileSync(event, JSON.stringify({
    pull_request: {
      number: 10, changed_files: 1,
      body: 'First increment of [https://github.com/example/example/issues/11](https://github.com/example/example/issues/11).',
    },
    repository: {owner: {login: 'example'}, name: 'example'},
  }));
  const result = spawnSync(process.execPath, classifier ? ['--import', fakeAzure, tracker] : [tracker], {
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
      AZURE_OPENAI_API_KEY: classifier ? 'test' : '',
      AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
      AZURE_OPENAI_DEPLOYMENT: 'test',
      AZURE_OPENAI_API_VERSION: 'test',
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

test('apply mode links partial work to its explicitly referenced epic without Azure', (context) => {
  const {result, writes} = runTracker(context, 'explicit');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Roadmap tracking mode: apply/);
  assert.match(result.stdout, /Roadmap decision \(apply\): link #11/);
  assert.deepEqual(writes.map((args) => args[3]), [
    'repos/example/example/issues/10/comments',
    'repos/example/example/issues/11/comments',
    'repos/example/example/issues/comments/100',
  ]);
  assert.match(writes[0].at(-1), /roadmap-tracking:10:link:11/);
  assert.match(writes[1].at(-1), /Related work in https:\/\/github\.com\/example\/example\/pull\/10/);
  assert.match(writes[2].at(-1), /:done -->[\s\S]+Tracked roadmap work in #11/);
});

test('report mode shows the explicit link without writing', (context) => {
  const {result, writes} = runTracker(context, 'explicit', 'report');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Roadmap decision \(report\): link #11/);
  assert.deepEqual(writes, []);
});

for (const scenario of ['classifier-unavailable', 'context-unavailable']) {
  test(`keeps the explicit leaf link when ${scenario.replace('-', ' is ')}`, (context) => {
    const {result, writes} = runTracker(context, scenario);
    assert.equal(result.status, 0, result.stderr);
    if (scenario === 'classifier-unavailable') assert.match(result.stdout, /Test classifier received eligible leaf/);
    assert.match(result.stdout, /Optional roadmap classification failed/);
    assert.match(result.stdout, /Roadmap decision \(apply\): link #11/);
    assert.deepEqual(writes.map((args) => args[3]), [
      'repos/example/example/issues/10/comments',
      'repos/example/example/issues/11/comments',
      'repos/example/example/issues/comments/100',
    ]);
    assert.match(writes[1].at(-1), /Related work in /);
  });
}

test('fails without writing when classification fails without a verified explicit link', (context) => {
  const {result, writes} = runTracker(context, 'classifier-no-reference');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Azure OpenAI returned HTTP 503/);
  assert.deepEqual(writes, []);
});

test('closes the explicitly referenced leaf when classification verifies a close', (context) => {
  const {result, writes} = runTracker(context, 'classifier-close');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Roadmap decision \(apply\): close #11/);
  assert.equal(writes.filter((args) => args[3] === 'repos/example/example/issues/11' && args.includes('PATCH')).length, 1);
});

for (const scenario of ['edited', 'missing', 'closed', 'locked', 'pull-request']) {
  test(`apply mode skips the explicit link when the reference is ${scenario}`, (context) => {
    const {result, writes} = runTracker(context, scenario);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(writes, []);
  });
}
