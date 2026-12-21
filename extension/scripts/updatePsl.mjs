// Writes publicSuffixList.js from the Public Suffix List (its repository,
// github.com/publicsuffix/list): every rule, ICANN
// and private sections (github.io, uk.com, trycloudflare.com…), Unicode
// rules converted to punycode (hosts in URLs are ASCII). Run with `make psl`
// every few months (AGENTS.md, "Periodic maintenance").
// The private section (rules a company registers for its customers:
// github.io, com.de, co.pl…) is written after the ICANN one, from
// PUBLIC_SUFFIX_PRIVATE_FROM on: siteRelation.js tells another customer of
// the same host from two unrelated sites with it.
// PSL_SOURCE=<url>: another copy of the list (a commit's, to add the sections
// without refreshing the rules); the date is kept when the rules don't change.
// `--check`: writes nothing; says whether the bundled list differs from the
// current one — exit 3 when it does (the monthly psl.yml workflow opens an
// issue), any other failure (download, parse) is a plain error.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, parseList, render } from './pslFile.mjs';

// The list's own repository: publicsuffix.org's copy sits behind a CDN that
// caches it for a day (max-age 86400), so two runs could see two versions
// and the monthly check would cry wolf.
const SOURCE = process.env.PSL_SOURCE || 'https://raw.githubusercontent.com/publicsuffix/list/main/public_suffix_list.dat';
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'publicSuffixList.js');

const res = await fetch(SOURCE);
if (!res.ok) throw new Error(`${SOURCE}: ${res.status}`);
const parsed = parseList(await res.text());
const rules = new Set([...parsed.icann, ...parsed.priv]);
if (!parsed.priv.includes('github.io') || parsed.priv.includes('com')) throw new Error('unreadable sections');
if (rules.size < 5000 || !rules.has('com') || !rules.has('github.io')) throw new Error(`suspicious list: ${rules.size} rules`);

const bundled = (() => { try { return readFileSync(out, 'utf8'); } catch { return ''; } })();
const diff = compare(bundled, parsed);
if (process.argv.includes('--check')) {
  const date = diff.date || 'unknown';
  if (diff.upToDate) { console.log(`publicSuffixList.js (${date}) is up to date.`); process.exit(0); }
  if (diff.added.length || diff.removed.length) console.log(`publicSuffixList.js (${date}) is behind: ${diff.added.length} rules added, ${diff.removed.length} removed upstream.`);
  if (diff.sections) console.log('publicSuffixList.js marks the private section elsewhere (PUBLIC_SUFFIX_PRIVATE_FROM): regenerate it.');
  if (diff.order) console.log('publicSuffixList.js has the same rules in another order: regenerate it.');
  if (diff.added.length) console.log(`Added: ${diff.added.slice(0, 40).join(', ')}${diff.added.length > 40 ? ', …' : ''}`);
  if (diff.removed.length) console.log(`Removed: ${diff.removed.slice(0, 40).join(', ')}${diff.removed.length > 40 ? ', …' : ''}`);
  process.exit(3);
}
// The date only moves when the rules do (sections or order alone keep it).
const updated = !diff.added.length && !diff.removed.length && diff.date ? diff.date : new Date().toISOString().slice(0, 10);
writeFileSync(out, render({ source: SOURCE, updated, ...parsed }));
console.log(`publicSuffixList.js: ${rules.size} rules, ${updated}`);
