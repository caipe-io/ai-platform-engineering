import assert from 'node:assert/strict';
import {test} from 'node:test';
import {singleIssueReference, validateDecision} from './decision.mjs';

const evidence = 'Adds keyboard shortcuts for opening the file picker.';
const context = {
  pr: {title: 'Add file picker shortcuts', body: evidence},
  epics: [{number: 10}],
  issues: [
    {number: 11, state: 'open', canClose: true},
    {number: 12, state: 'closed', canClose: true},
    {number: 13, state: 'open', canClose: false},
  ],
};
const decision = (action, target, overrides = {}) => ({action, target, confidence: 'high', evidence, ...overrides});

test('selects a unique rendered issue link in the same repository', () => {
  const local = '<a href="https://github.com/example/example/issues/11">#11</a>';
  const external = '<a href="https://github.com/other/example/issues/12">other/example#12</a>';
  const pull = '<a href="https://github.com/example/example/pull/13">#13</a>';
  assert.equal(singleIssueReference(local + local + external + pull, 'example/example'), 11);
  assert.equal(singleIssueReference(external + pull, 'example/example'), null);
  assert.equal(singleIssueReference(local + local.replaceAll('11', '12'), 'example/example'), null);
  assert.equal(singleIssueReference('<code>https://github.com/example/example/issues/11</code>', 'example/example'), null);
});

test('accepts supported decisions for eligible targets', () => {
  assert.deepEqual(validateDecision(decision('close', 11), context), {action: 'close', target: 11});
  assert.deepEqual(validateDecision(decision('link', 13), context), {action: 'link', target: 13});
  assert.deepEqual(validateDecision(decision('create', 10), context), {action: 'create', target: 10});
});

test('rejects uncertain, invented, and unsupported decisions', () => {
  assert.equal(validateDecision(decision('close', 11, {confidence: 'low'}), context), null);
  assert.equal(validateDecision(decision('close', 11, {evidence: 'This sentence has no source.'}), context), null);
  assert.equal(validateDecision(decision('close', 99), context), null);
  assert.equal(validateDecision(decision('reopen', 11), context), null);
  assert.equal(validateDecision(decision('create', 11), context), null);
});

test('closes only open eligible tasks', () => {
  assert.equal(validateDecision(decision('close', 12), context), null);
  assert.equal(validateDecision(decision('close', 13), context), null);
  assert.equal(validateDecision(decision('link', 12), context), null);
});

test('an explicit issue reference prevents creating a new issue', () => {
  const referenced = {...context, pr: {...context.pr, body: `${evidence} See #11.`}};
  assert.equal(validateDecision(decision('create', 10), referenced), null);
  assert.deepEqual(validateDecision(decision('close', 11), referenced), {action: 'close', target: 11});
});
