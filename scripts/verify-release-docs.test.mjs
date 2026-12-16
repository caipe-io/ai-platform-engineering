import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyReleaseHighlight, verifyReleasePost} from './verify-release-docs.mjs';

const post = `---
slug: release-1-2-2
date: 2026-01-01T14:00:00
authors: [first, second]
---
## Highlights`;
const entry = {version: '1.2.2', date: '2026-01-02', href: '/releases/release-1-2-2',
  title: 'Example feature', summary: 'Use the example feature.'};
const previous = {...entry, version: '1.2.1'};
const postInput = {filename: '2026-01-01-release-1-2-2.md', post,
  expectedAuthors: ['first', 'second'], authorKeys: new Set(['first', 'second'])};
const highlightInput = {version: entry.version, entries: [entry, previous], publishedAt: '2026-01-02T00:10:00Z',
  url: `https://caipe.io${entry.href}`};

test('accepts release post metadata before a roadmap entry exists', () => {
  verifyReleasePost(postInput);
});

test('leaves canonical slug handling to the resolver', () => {
  for (const slug of ['"slug": release-1-2-2', "'slug' : \"release-1-2-2\" # canonical post"]) {
    verifyReleasePost({...postInput, post: post.replace('slug: release-1-2-2', slug)});
  }
});

test('rejects date-only, impossible and non-matching dates for a new post', () => {
  for (const date of ['2026-01-01', '2026-02-30T14:00:00', '2026-01-02T14:00:00']) {
    assert.throws(() => verifyReleasePost({...postInput, post: post.replace('2026-01-01T14:00:00', date)}), /UTC publication/);
  }
  verifyReleasePost({...postInput, legacy: true, post: post.replace('T14:00:00', '')});
});

test('rejects missing contributors, unknown keys and duplicate credits', () => {
  for (const authors of ['first', 'first, example', 'first, second, second']) {
    assert.throws(() => verifyReleasePost({...postInput, post: post.replace('first, second', authors)}), /must credit/);
  }
});

test('uses the actual publication date and the resolver URL for a released highlight', () => {
  verifyReleaseHighlight(highlightInput);
  const seriesPath = '/releases/release-1-2-0';
  verifyReleaseHighlight({...highlightInput, url: `https://caipe.io${seriesPath}`,
    entries: [{...entry, href: seriesPath}]});
  assert.throws(() => verifyReleaseHighlight({...highlightInput, publishedAt: ''}), /published stable release/);
});

test('rejects a missing, duplicated, misordered, predated or mismatched published roadmap entry', () => {
  for (const entries of [[previous], [entry, entry], [previous, entry],
    [{...entry, date: '2026-01-01'}], [{...entry, href: '/releases/example'}]]) {
    assert.throws(() => verifyReleaseHighlight({...highlightInput, entries}), /Recently released/);
  }
});
