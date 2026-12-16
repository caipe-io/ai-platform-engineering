import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';

const repository = 'caipe-io/ai-platform-engineering';
const catalog = new URL('../docs/releases/authors.yml', import.meta.url);
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
const [from, to, mode, ...extra] = process.argv.slice(2);

if (!from || !to || (mode !== undefined && mode !== '--write') || extra.length) {
  throw new Error('Usage: node scripts/release-contributors.mjs <from> <to> [--write]');
}

// Historical Git identities and secondary accounts share one release author key.
const aliases = new Map(Object.entries({
  cmcc: 'analect',
  'bruce-shu': 'shuchangbruce',
  erikmlutz: 'cisco-erilutz',
  'kevin-kantesaria': 'kevkantes',
  'nuo-tang-x-nutang-cisco-international-limited-at-cisco': 'tneverlandz7',
  'omar-jawaid-x-ojawaid-cisco-international-limited-at-cisco': 'umarfj',
  'pujitha-paladugu': 'pujitha24',
  'sri-aradhyula': 'sriaradhyula',
  thuncisco: 'thun78',
}));

function isAutomation(name, email) {
  return /\[bot\]/i.test(name + email)
    || /^(?:Claude(?: Code| Opus.*| Sonnet.*| Haiku.*)?|Cursor|Copilot|Grid|caipe-ci-bot|fossabot)$/i.test(name)
    || /@(?:anthropic\.com|cursor\.com)$/i.test(email);
}

function githubAuthors(commits) {
  const authors = new Map();
  for (let offset = 0; offset < commits.length; offset += 20) {
    const fields = commits.slice(offset, offset + 20).map((sha, index) => `
      commit${index}: object(oid: "${sha}") {
        ... on Commit { authors(first: 100) { nodes { email user { login name } } } }
      }`);
    const query = `query { repository(owner: "caipe-io", name: "ai-platform-engineering") {
      ${fields.join('\n')}
    } }`;
    const result = JSON.parse(execFileSync('gh', [
      'api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
    ], {encoding: 'utf8'}));
    for (const commit of Object.values(result.data.repository)) {
      if (!commit) throw new Error(`A commit in the release range is unavailable in ${repository}`);
      for (const {email, user} of commit.authors.nodes) {
        if (user) authors.set(email.toLowerCase(), user);
      }
    }
  }
  return authors;
}

const identities = new Map();
const base = git('rev-parse', '--verify', '--end-of-options', `${from}^{commit}`).trim();
const head = git('rev-parse', '--verify', '--end-of-options', `${to}^{commit}`).trim();
const log = git('log', '-z', '--format=%H%x00%an <%ae>%n%(trailers:key=Co-authored-by,valueonly)', `${base}..${head}`);
const records = log.split('\0');
for (let index = 0; index < records.length - 1; index += 2) {
  const sha = records[index];
  for (const line of records[index + 1].split('\n')) {
    const match = line.trim().match(/^(.+?)\s*<([^<>]+)>$/);
    if (!match) continue;
    const [, name, rawEmail] = match;
    const email = rawEmail.toLowerCase();
    if (!identities.has(email) && !isAutomation(name, email)) {
      identities.set(email, {name, sha});
    }
  }
}

const authors = githubAuthors([...new Set([...identities.values()].map(({sha}) => sha))]);
const entries = new Map();
for (const [email, {name}] of identities) {
  const user = authors.get(email);
  const noreplyLogin = email.match(/^(?:\d+\+)?([a-z\d-]+)@users\.noreply\.github\.com$/i)?.[1];
  const login = user?.login ?? noreplyLogin;
  if (login && isAutomation(login, email)) continue;
  // A default machine account provides no contributor identity.
  if (!login && /^ubuntu$/i.test(name)) continue;
  const displayName = user?.name?.trim() || name;
  // Git identities without a linked account still receive a byline.
  const identity = login?.toLowerCase() ?? displayName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  if (!identity) throw new Error(`Could not generate a contributor key in ${from}..${to}`);
  const key = aliases.get(identity) ?? identity;
  if (identity === key || !entries.has(key)) {
    entries.set(key, {name: displayName, login: login && key});
  }
}

const contents = readFileSync(catalog, 'utf8');
const known = new Set([...contents.matchAll(/^([^\s:#][^:\n]*):\s*$/gm)].map((match) => match[1]));
const keys = [...entries.keys()].sort();
const additions = keys.filter((key) => !known.has(key)).map((key) => {
  const {name, login} = entries.get(key);
  const profile = login ? `
  url: https://github.com/${login}
  image_url: https://github.com/${login}.png
  socials:
    github: ${login}` : '';
  return `${key}:\n  name: ${JSON.stringify(name)}${profile}\n`;
});

if (additions.length) {
  if (mode === '--write') {
    writeFileSync(catalog, `${contents.trimEnd()}\n\n${additions.join('\n')}`);
  } else {
    process.stderr.write(additions.join('\n'));
  }
}

console.log(`authors: [${keys.join(', ')}]`);
