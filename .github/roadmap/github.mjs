import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

export const roadmap = JSON.parse(readFileSync(new URL('../../docs/src/roadmap/roadmap.json', import.meta.url)));
export const repository = process.env.GITHUB_REPOSITORY;
const apiVersion = 'X-GitHub-Api-Version: 2026-03-10';

export function api(endpoint, args = []) {
  return JSON.parse(execFileSync('gh', ['api', '-H', apiVersion, endpoint, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  }));
}

export function pages(path) {
  return api(`repos/${repository}/${path}`, ['--paginate', '--slurp']).flat();
}

export function issue(number) {
  return api(`repos/${repository}/issues/${number}`);
}

function optionalIssue(path) {
  try {
    return api(`repos/${repository}/issues/${path}`);
  } catch (error) {
    if (error.status === 1 && /\bHTTP 404\b/.test(error.stderr ?? '')) return null;
    throw error;
  }
}

export function findIssue(number) {
  return optionalIssue(number);
}

export function parentIssue(number) {
  return optionalIssue(`${number}/parent`);
}
