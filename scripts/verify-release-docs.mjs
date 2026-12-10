import {execFileSync} from 'node:child_process';
import {readdirSync, readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const stable = /^\d+\.\d+\.\d+$/;
const versionOrder = (a, b) => a.localeCompare(b, 'en', {numeric: true});

export function verifyReleasePost({post, filename, expectedAuthors, authorKeys, legacy = false}) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(post)?.[1] ?? '';
  const date = /^date:\s*(\S+)\s*$/m.exec(frontmatter)?.[1] ?? '';
  const publishedDate = date.slice(0, 10);
  const pattern = legacy ? /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d)?$/ : /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/;
  const dateTime = date.length === 10 ? `${date}T00:00:00` : date;
  const parsedDate = new Date(`${dateTime}Z`);
  if (!pattern.test(date) || Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 19) !== dateTime || !filename.startsWith(`${publishedDate}-`)) {
    throw new Error(`${filename} needs a valid UTC publication date and time that matches its filename`);
  }

  const rawAuthors = /^authors:[ \t]*\[([^\r\n]*)\][ \t]*$/m.exec(frontmatter)?.[1] ?? '';
  const authors = rawAuthors.split(',').map(key => key.trim()).filter(Boolean);
  if (!authors.length || authors.some(key => !authorKeys.has(key)) ||
      JSON.stringify(authors.sort()) !== JSON.stringify([...expectedAuthors].sort())) {
    throw new Error(`${filename} must credit exactly [${expectedAuthors.join(', ')}]. Run scripts/release-contributors.mjs for the release range.`);
  }
}

export function verifyReleaseHighlight({version, publishedAt, url, entries}) {
  const published = new Date(publishedAt);
  if (!stable.test(version) || typeof publishedAt !== 'string' || Number.isNaN(published.getTime())) {
    throw new Error('Recently released validation requires a published stable release');
  }
  const publishedDate = published.toISOString().slice(0, 10);
  const {origin, pathname, search, hash} = new URL(url);
  if (origin !== 'https://caipe.io' || !/^\/releases\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(pathname) || search || hash) {
    throw new Error('Recently released validation requires the canonical release post URL');
  }
  const matching = entries.filter(entry => entry.version === version);
  if (matching.length !== 1 || matching[0].href !== pathname ||
      matching[0].date !== publishedDate || !matching[0].title?.trim() || !matching[0].summary?.trim()) {
    throw new Error(`Recently released needs one ${version} entry with the release post's date, link, title and summary`);
  }
  if (entries.some((entry, index) => index > 0 && (
    entry.date > entries[index - 1].date ||
    (entry.date === entries[index - 1].date && versionOrder(entry.version, entries[index - 1].version) > 0)
  ))) {
    throw new Error('Recently released must list the newest entries first');
  }
}

function main(args) {
  if (args[0] === '--highlight') {
    const [, version, publishedAt, url] = args;
    const entries = JSON.parse(readFileSync(new URL('../docs/src/roadmap/recent-releases.json', import.meta.url), 'utf8'));
    verifyReleaseHighlight({version, publishedAt, url, entries});
    console.log(`Recently released verified for ${version}`);
    return;
  }
  const [version, head, mode] = args;
  if (!stable.test(version ?? '') || !head || (mode !== undefined && mode !== '--series-post')) {
    throw new Error('Usage: node scripts/verify-release-docs.mjs <post-version> <git-ref> [--series-post] or --highlight <release-version> <published-at> <canonical-url>');
  }
  const previous = execFileSync('git', ['tag', '--sort=-version:refname'], {encoding: 'utf8'})
    .split('\n').find(tag => stable.test(tag) && versionOrder(tag, version) < 0);
  if (!previous) throw new Error(`No previous stable tag found for ${version}`);

  const releases = new URL('../docs/releases/', import.meta.url);
  const suffix = `release-${version.replaceAll('.', '-')}`;
  const posts = readdirSync(releases).filter(name => name.endsWith(`${suffix}.md`) || name.endsWith(`${suffix}.mdx`));
  if (posts.length !== 1) throw new Error(`Expected one post for ${version}`);
  const [filename] = posts;
  const credits = execFileSync(process.execPath, ['scripts/release-contributors.mjs', previous, head], {encoding: 'utf8'});
  const expectedAuthors = /^authors: \[(.*)\]\s*$/.exec(credits)?.[1].split(', ').filter(Boolean) ?? [];
  const catalog = readFileSync(new URL('authors.yml', releases), 'utf8');
  const authorKeys = new Set([...catalog.matchAll(/^([^\s:#][^:\n]*):[ \t]*$/gm)].map(match => match[1]));
  verifyReleasePost({filename, expectedAuthors, authorKeys,
    post: readFileSync(new URL(filename, releases), 'utf8'), legacy: mode === '--series-post'});
  console.log(`Release documentation verified for ${version} (${previous}..${head})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
