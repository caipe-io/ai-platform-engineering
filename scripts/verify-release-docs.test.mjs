import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyReleaseDocs} from './verify-release-docs.mjs';

const post = `---
slug: release-1-2-2
date: 2026-01-01T14:00:00
authors: [first, second]
---
## Highlights`;
const entry = {version: '1.2.2', date: '2026-01-01', href: '/releases/release-1-2-2',
  title: 'Example feature', summary: 'Use the example feature.'};
const previous = {...entry, version: '1.2.1'};
const input = {version: entry.version, filename: '2026-01-01-release-1-2-2.md',
  post, entries: [entry, previous], expectedAuthors: ['first', 'second'], authorKeys: new Set(['first', 'second'])};

test('accepts a complete release entry with a UTC timestamp and complete contributor credits', () => {
  verifyReleaseDocs(input);
});

test('rejects date-only, impossible and non-matching dates for a new post', () => {
  for (const date of ['2026-01-01', '2026-02-30T14:00:00', '2026-01-02T14:00:00']) {
    assert.throws(() => verifyReleaseDocs({...input, post: post.replace('2026-01-01T14:00:00', date)}), /UTC publication/);
  }
  verifyReleaseDocs({...input, legacy: true, post: post.replace('T14:00:00', '')});
});

test('rejects missing contributors, unknown keys and duplicate credits', () => {
  for (const authors of ['first', 'first, example', 'first, second, second']) {
    assert.throws(() => verifyReleaseDocs({...input, post: post.replace('first, second', authors)}), /must credit/);
  }
});

test('rejects a missing, duplicated, misordered or mismatched roadmap entry', () => {
  for (const entries of [[previous], [entry, entry], [previous, entry], [{...entry, href: '/releases/example'}]]) {
    assert.throws(() => verifyReleaseDocs({...input, entries}), /Recently released/);
  }
});
