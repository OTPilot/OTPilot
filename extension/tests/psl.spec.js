// make psl / psl_check (scripts/pslFile.mjs): the bundled list holds the
// private section after the ICANN one, and the check notices when the
// sections or the order are not what the list says, not only new rules.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { compare, parseList, render, readBundled } from '../scripts/pslFile.mjs';

const LIST = `// ===BEGIN ICANN DOMAINS===
com
co.uk
*.ck
!www.ck
// ===END ICANN DOMAINS===
// ===BEGIN PRIVATE DOMAINS===
github.io
com.de
// ===END PRIVATE DOMAINS===
`;

test('the private section comes after the ICANN rules', () => {
  const parsed = parseList(LIST);
  expect(parsed).toEqual({ icann: ['!www.ck', '*.ck', 'co.uk', 'com'], priv: ['com.de', 'github.io'] });
  const js = render({ source: 'x', updated: '2026-01-01', ...parsed });
  expect(readBundled(js)).toEqual({ date: '2026-01-01', rules: ['!www.ck', '*.ck', 'co.uk', 'com', 'com.de', 'github.io'], privateFrom: 4 });
  expect(compare(js, parsed).upToDate).toBe(true);
});

test('the check notices new rules, another private section start and another order', () => {
  const parsed = parseList(LIST);
  const js = render({ source: 'x', updated: '2026-01-01', ...parsed });
  expect(compare(js, parseList(LIST + 'example.app\n'))).toMatchObject({ added: ['example.app'], upToDate: false });
  // Same rules, the private section marked one rule later.
  const moved = js.replace('PUBLIC_SUFFIX_PRIVATE_FROM = 4', 'PUBLIC_SUFFIX_PRIVATE_FROM = 5');
  expect(compare(moved, parsed)).toMatchObject({ added: [], removed: [], sections: true, upToDate: false });
  // Same rules and start, in another order (a private rule among the ICANN ones).
  const shuffled = js.replace("'!www.ck,*.ck,co.uk,com,com.de,github.io'", "'!www.ck,*.ck,co.uk,com.de,com,github.io'");
  expect(compare(shuffled, parsed)).toMatchObject({ sections: false, order: true, upToDate: false });
  // A file from before the sections existed.
  expect(compare(js.replace(/\nconst PUBLIC_SUFFIX_PRIVATE_FROM = \d+;/, ''), parsed)).toMatchObject({ sections: true, upToDate: false });
});

test('the bundled publicSuffixList.js is in the order and sections it is generated in', () => {
  const b = readBundled(readFileSync(new URL('../publicSuffixList.js', import.meta.url), 'utf8'));
  const icann = b.rules.slice(0, b.privateFrom), priv = b.rules.slice(b.privateFrom);
  expect(icann).toEqual([...icann].sort());
  expect(priv).toEqual([...priv].sort());
  expect(priv).toContain('github.io');
  expect(icann).toContain('co.uk');
});
