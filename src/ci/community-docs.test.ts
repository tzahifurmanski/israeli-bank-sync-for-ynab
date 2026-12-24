import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCT_NAME } from '../sync/product.js';
import { SYNC_PROVIDERS, isSyncProvider } from '../sync/sync-providers.js';
import { ENTRIES_DIR } from './changelog-entries.js';
import { CREDENTIAL_FIELDS } from '../../mcp-servers/israeli-banks/src/types.js';

/**
 * Community documents guard (DECISIONS #110).
 *
 * The repository is published for strangers, so a few sentences must not be lost in an edit:
 *
 *   1. README.md has a Disclaimer section that says the project is not affiliated with anyone.
 *   2. CONTRIBUTING.md exists and carries the relicensing grant and the no-personal-data rule.
 *   3. CODE_OF_CONDUCT.md exists and is the Contributor Covenant.
 *   4. None of those three files contains an email address (the maintainer is reached through
 *      GitHub, never by a published address).
 *   5. The licence and attribution text (DECISIONS #139): the README's Licence section carries
 *      the copyright line, a "Commercial licensing" subsection that says the AGPL allows
 *      commercial use, and a "Name" note; the Disclaimer keeps YNAB's not-affiliated sentences
 *      word for word and each of its plain-language points; `NOTICE` names the product, the
 *      holder and the licence; CONTRIBUTING.md's grant names the holder. The holder is the root
 *      `package.json` `author`, which `license-metadata.test.ts` holds to a name alone.
 *   6. The provider lists a visitor reads (DECISIONS #147): the bank-failure issue form offers
 *      exactly the providers the app syncs (`SYNC_PROVIDERS`), the README's "Supported
 *      providers" table has a row for each of them, its "Not supported" line names every other
 *      bank the scraper library knows, and docs/STATUS.md's provider table lists the same keys.
 *
 * Pure fs, repo root = `process.cwd()`. Run via `npm run test:sync -- src/ci/community-docs.test.ts`.
 */

const ROOT = process.cwd();
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The text of a `## <title>` section: from its heading to the next `## ` heading or the end. */
function section(markdown: string, title: string): string | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** The text of a `### <title>` subsection: to the next `### ` or `## ` heading or the end. */
function subsection(markdown: string, title: string): string | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `### ${title}`);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{2,3} /.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;

/** The copyright holder: the root manifest's `author`, or '' when it has none. */
function copyrightHolder(): string {
  const { author } = JSON.parse(read('package.json')) as { author?: unknown };
  return typeof author === 'string' ? author.trim() : '';
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('community documents', () => {
  it('README has a Disclaimer section saying the project is not affiliated', () => {
    const disclaimer = section(read('README.md'), 'Disclaimer');
    expect(disclaimer).not.toBeNull();
    expect(disclaimer?.toLowerCase()).toContain('not affiliated');
  });

  it('CONTRIBUTING.md exists and carries the relicensing grant, to the named holder', () => {
    expect(fs.existsSync(path.join(ROOT, 'CONTRIBUTING.md'))).toBe(true);
    const grant = section(read('CONTRIBUTING.md'), 'Licensing of contributions');
    // The grant's operative words, not one substring: "we do not relicense" must not pass.
    expect(grant).toContain('AGPL-3.0-only');
    const holder = copyrightHolder();
    expect(holder).not.toBe('');
    // The grant goes to a person (DECISIONS #139): the maintainer, named as the copyright holder.
    expect(grant).toMatch(
      new RegExp(
        `grant the project maintainer and copyright holder, ${escapeRegExp(holder)}, a perpetual, ` +
          'worldwide, non-exclusive, royalty-free,\\s+irrevocable licence'
      )
    );
    expect(grant).toMatch(/sublicense and relicense your contribution under other terms/);
  });

  it('CONTRIBUTING.md carries the personal-data rule and the pseudonyms', () => {
    const rule = section(read('CONTRIBUTING.md'), 'No personal data');
    expect(rule).not.toBeNull();
    expect(rule).toContain('must never contain');
    expect(rule).toContain('Alex and Sam');
  });

  it('CODE_OF_CONDUCT.md exists and is the Contributor Covenant', () => {
    expect(fs.existsSync(path.join(ROOT, 'CODE_OF_CONDUCT.md'))).toBe(true);
    expect(read('CODE_OF_CONDUCT.md').trimStart()).toMatch(
      /^# Contributor Covenant Code of Conduct/
    );
  });

  it.each(['README.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'NOTICE'])(
    '%s contains no email address',
    (file) => {
      expect(read(file)).not.toMatch(EMAIL);
    }
  );
});

describe('licence and attribution (DECISIONS #139)', () => {
  /** YNAB's not-affiliated statement, in the words its API terms give (DECISIONS #137). */
  const YNAB_STATEMENT =
    'We are not affiliated, associated, or in any way officially connected with YNAB or any of ' +
    'its subsidiaries or affiliates. The official YNAB website can be found at ' +
    'https://www.ynab.com. The names YNAB and You Need A Budget, as well as related names, ' +
    'tradenames, marks, trademarks, emblems, and images are registered trademarks of YNAB.';

  const readme = (): string => read('README.md');
  const licence = (): string => section(readme(), 'Licence') ?? '';
  const copyrightLine = (): string => `Copyright (C) 2026 ${copyrightHolder()}`;

  it('the README Licence section carries the copyright line and the licence', () => {
    expect(copyrightHolder()).not.toBe('');
    expect(licence().split('\n')).toContain(copyrightLine());
    expect(licence()).toContain('AGPL-3.0-only');
    expect(licence()).toContain('[NOTICE](NOTICE)');
  });

  it('the Licence section offers a commercial licence, and says the AGPL allows commercial use', () => {
    expect(licence()).toContain('### Commercial licensing');
    const offer = subsection(readme(), 'Commercial licensing');
    expect(offer).not.toBeNull();
    expect(offer).toContain('AGPL-3.0-only');
    expect(offer).toContain('the AGPL allows commercial use');
    expect(offer).toContain('needs a separate licence from the copyright holder');
    expect(offer).toMatch(
      /\[Discussions\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/discussions\)/
    );
  });

  it('no community document says the AGPL forbids commercial use', () => {
    // "forbids", "prohibits", "bans" or "does not allow/permit", unless negated ("does not forbid").
    const wrong =
      /(AGPL|licen[cs]e)[^.\n]*(?<!\b(not|never) )\b(forbids?|prohibits?|bans?|does not (allow|permit))\b[^.\n]*commercial/i;
    // The rule itself, so a loosened pattern fails here even while the documents are clean.
    expect('The AGPL forbids commercial use.').toMatch(wrong);
    expect('This licence does not permit commercial use.').toMatch(wrong);
    expect('The AGPL allows commercial use.').not.toMatch(wrong);
    expect('The AGPL does not forbid commercial use.').not.toMatch(wrong);
    for (const file of ['README.md', 'CONTRIBUTING.md', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
      expect(`${file}: ${read(file)}`).not.toMatch(wrong);
    }
  });

  it('the Licence section has a Name note that claims no trademark', () => {
    expect(licence()).toContain('### Name');
    const name = subsection(readme(), 'Name');
    expect(name).not.toBeNull();
    expect(name).toContain("The licence covers the code, not the project's name.");
    expect(name).toContain('use a different name');
    expect(name).toContain('must not suggest that this project or its maintainer endorses it');
    expect(name).not.toMatch(/trademark|®|™/i);
  });

  it("the Disclaimer keeps YNAB's statement word for word, and the banks' no-affiliation", () => {
    const disclaimer = section(readme(), 'Disclaimer') ?? '';
    expect(disclaimer.replace(/\s+/g, ' ')).toContain(YNAB_STATEMENT);
    expect(disclaimer).toContain(
      'Nor is the project affiliated with, endorsed by or supported by any bank or card company named here'
    );
  });

  it.each([
    ['own accounts', 'Use it only with your own accounts'],
    ['a bank may lock the account or address', 'blocked or locked'],
    ['wrong, duplicate or missing imports', 'a wrong or duplicate transaction, or miss one'],
    ['the user reviews the import', 'you are responsible for reviewing what you import'],
    ['local data in plain text', 'session files hold bank rows in plain text'],
    ['not financial advice', 'nothing in it is financial advice'],
    ['the OneZero certificate', 'you are responsible for having the right to use it'],
    ['no warranty', 'without any warranty'],
    ['no liability', 'not liable for any loss or damage'],
    ['the licence sections', 'Sections 15 and 16 of the [licence](LICENSE)'],
    ['not legal advice', 'not legal advice'],
  ])('the Disclaimer says: %s', (_point, words) => {
    expect(section(readme(), 'Disclaimer')?.replace(/\s+/g, ' ')).toContain(words);
  });

  it('NOTICE names the product, the copyright holder and the licence', () => {
    expect(fs.existsSync(path.join(ROOT, 'NOTICE'))).toBe(true);
    const lines = read('NOTICE').split('\n');
    expect(lines[0]).toBe(PRODUCT_NAME);
    expect(lines[1]).toBe(copyrightLine());
    const text = read('NOTICE').replace(/\s+/g, ' ');
    expect(text).toContain('GNU Affero General Public License');
    expect(text).toContain('version 3 only (SPDX: AGPL-3.0-only)');
    expect(text).toContain('WITHOUT ANY WARRANTY');
    expect(text).toContain('in the file LICENSE');
    expect(text).toContain('THIRD_PARTY_NOTICES.md');
    expect(text).toContain('"Commercial licensing" in README.md');
  });
});

describe('SUPPORT.md and CODEOWNERS', () => {
  it('SUPPORT.md says where to ask, what to include, what never to post and where security goes', () => {
    const text = read('SUPPORT.md');
    expect(text).toContain('/discussions');
    expect(text).toMatch(/Never post personal or bank data/);
    expect(text).toContain('(SECURITY.md)');
    expect(text).toMatch(/no promise of a reply time/);
    expect(text).not.toMatch(EMAIL);
  });

  it('CODEOWNERS owns every file by the repository owner named in package.json', () => {
    const owner = repositoryAddress().split('/').slice(-2, -1)[0];
    expect(owner).toBeTruthy();
    expect(read('.github/CODEOWNERS').trim()).toBe(`* @${owner}`);
  });
});

describe('SECURITY.md', () => {
  it('exists, with the reporting and supported-versions headings', () => {
    expect(fs.existsSync(path.join(ROOT, 'SECURITY.md'))).toBe(true);
    const text = read('SECURITY.md');
    expect(section(text, 'Supported versions')).not.toBeNull();
    expect(section(text, 'Reporting a vulnerability')).not.toBeNull();
    expect(section(text, 'Known limits')).not.toBeNull();
  });

  it('points reporters at private vulnerability reporting', () => {
    const reporting = section(read('SECURITY.md'), 'Reporting a vulnerability');
    expect(reporting?.toLowerCase()).toContain('private vulnerability reporting');
  });

  it('contains no email address', () => {
    expect(read('SECURITY.md')).not.toMatch(EMAIL);
  });
});

describe('CHANGELOG.md', () => {
  it('exists, in Keep a Changelog form, with a versioned or Unreleased heading', () => {
    expect(fs.existsSync(path.join(ROOT, 'CHANGELOG.md'))).toBe(true);
    const text = read('CHANGELOG.md');
    expect(text.trimStart()).toMatch(/^# Changelog\n/);
    expect(text).toMatch(
      /^## \[(Unreleased|\d+\.\d+\.\d+)\]( - (Unreleased|\d{4}-\d{2}-\d{2}))?$/m
    );
  });

  it.each([
    'CHANGELOG.md',
    ...fs.readdirSync(path.join(ROOT, ENTRIES_DIR)).map((file) => `${ENTRIES_DIR}/${file}`),
  ])('%s names no pull request, no ticket and no private link', (file) => {
    const text = read(file);
    expect(text).not.toMatch(/PR ?#\d+/);
    expect(text).not.toMatch(/\bYNA-\d+/);
    expect(text).not.toMatch(/claude\.ai\/|linear\.app\//i);
    expect(text).not.toMatch(EMAIL);
  });
});

/** The repository's own address, from the root manifest's `repository` field. */
function repositoryAddress(): string {
  const { repository } = JSON.parse(read('package.json')) as { repository?: { url?: string } };
  return (repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '');
}

function contactLinksOutsideRepository(urls: readonly string[]): string[] {
  const own = repositoryAddress();
  return urls.filter((url) => !url.startsWith(`${own}/`));
}

describe('issue and pull request templates', () => {
  const CHECKBOX =
    'I removed all real transactions, names, card and account numbers, tokens and passwords from this report.';
  const TEMPLATES = ['bug_report.yml', 'bank_failure.yml', 'feature_request.yml'];

  it.each(TEMPLATES)('%s opens with the required no-personal-data checkbox', (file) => {
    const text = read(`.github/ISSUE_TEMPLATE/${file}`);
    // The checkbox is the first body item, and it is required.
    const body = text.slice(text.indexOf('body:'));
    const first = body.split(/\n {2}- type: /)[1] ?? '';
    expect(first).toMatch(/^checkboxes/);
    expect(first).toContain(`- label: ${CHECKBOX}`);
    expect(first).toMatch(/required: true/);
  });

  it('config.yml turns blank issues off and links security and discussions', () => {
    const text = read('.github/ISSUE_TEMPLATE/config.yml');
    expect(text).toMatch(/^blank_issues_enabled: false$/m);
    expect(text).toContain('security/policy');
    expect(text).toContain('discussions');
  });

  it("config.yml links only under the repository's own address, in full", () => {
    // A relative link (`../discussions`) resolves against the page a reader is on, which is
    // not always the repository, so every contact link spells the full address.
    const urls = [...read('.github/ISSUE_TEMPLATE/config.yml').matchAll(/^\s+url: (\S+)$/gm)].map(
      (m) => m[1] ?? ''
    );
    expect(urls.length).toBeGreaterThan(0);
    expect(contactLinksOutsideRepository(urls)).toEqual([]);
    expect(contactLinksOutsideRepository(['../discussions', 'https://example.com/x'])).toEqual([
      '../discussions',
      'https://example.com/x',
    ]);
  });

  it('the bank failure dropdown lists exactly the providers the app syncs', () => {
    const text = read('.github/ISSUE_TEMPLATE/bank_failure.yml');
    const block = text.slice(text.indexOf('id: provider'), text.indexOf('id: error'));
    const listed = [...block.matchAll(/^ {8}- (\w+)$/gm)].map((m) => m[1]);
    expect(listed).toEqual([...SYNC_PROVIDERS]);
  });

  it('the pull request template keeps its sections and checklist', () => {
    const text = read('.github/PULL_REQUEST_TEMPLATE.md');
    for (const heading of ['What', 'Why', 'How', 'Test plan', 'Checklist']) {
      expect(section(text, heading)).not.toBeNull();
    }
    const checklist = section(text, 'Checklist') ?? '';
    for (const item of [
      'tests and showed each one failing without the change',
      'npm run lint',
      'pseudonyms Alex and Sam and cards 7101-7109',
      'decision record',
      'SECURITY.md',
      'licensing terms in CONTRIBUTING.md',
    ]) {
      expect(checklist).toContain(item);
    }
  });
});

describe('the provider lists a visitor reads', () => {
  /** How the README names each provider the scraper library knows. A new one fails below. */
  const README_NAMES: Record<string, string> = {
    hapoalim: 'Bank Hapoalim',
    oneZero: 'OneZero',
    max: 'Max',
    visaCal: 'Visa Cal',
    isracard: 'Isracard',
    amex: 'Amex',
    leumi: 'Bank Leumi',
    discount: 'Discount Bank',
    mercantile: 'Mercantile Bank',
    mizrahi: 'Mizrahi-Tefahot',
    otsarHahayal: 'Bank Otsar Ha-Hayal',
    beinleumi: 'First International Bank',
    union: 'Union Bank',
    massad: 'Bank Massad',
    yahav: 'Bank Yahav',
    behatsdaa: 'Behatsdaa',
    beyahadBishvilha: 'Beyahad Bishvilha',
  };
  const notSynced = Object.keys(CREDENTIAL_FIELDS).filter((p) => !isSyncProvider(p));
  const providers = (): string => subsection(read('README.md'), 'Supported providers') ?? '';

  it('has a README name for every provider the scraper library knows', () => {
    expect(Object.keys(README_NAMES).sort()).toEqual(Object.keys(CREDENTIAL_FIELDS).sort());
  });

  it('the README table has one row per provider the app syncs', () => {
    const rows = [...providers().matchAll(/^\| ([^|]+?) \|/gm)]
      .map((m) => m[1])
      .filter((cell) => cell !== 'Provider' && !/^-+$/.test(cell ?? ''));
    expect([...rows].sort()).toEqual(SYNC_PROVIDERS.map((p) => README_NAMES[p]).sort());
  });

  it('the README says which banks the library knows and the app does not sync', () => {
    const line = /^\*\*Not supported\.\*\* .*$/m.exec(providers())?.[0] ?? '';
    expect(line).not.toBe('');
    for (const p of notSynced) expect(line).toContain(README_NAMES[p]);
    for (const p of SYNC_PROVIDERS) expect(line).not.toContain(README_NAMES[p]);
  });

  it('docs/STATUS.md lists exactly the provider keys the app syncs', () => {
    const keys = [...read('docs/STATUS.md').matchAll(/^\| [^|]+ \(`(\w+)`\) \|/gm)].map(
      (m) => m[1]
    );
    expect([...keys].sort()).toEqual([...SYNC_PROVIDERS].sort());
  });
});
