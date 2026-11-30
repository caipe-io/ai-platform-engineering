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
