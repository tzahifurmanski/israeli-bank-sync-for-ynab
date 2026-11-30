import fs from 'node:fs';
import path from 'node:path';

import { describe, it, expect } from '@jest/globals';

import {
  compareAudit,
  idsMissingFrom,
  parseAcceptedList,
  parseAuditAdvisories,
  renderComparison,
  type AcceptedAdvisory,
} from './audit-accepted.js';

const ROOT = process.cwd();
const DECISIONS_DIR = path.join(ROOT, 'docs', 'decisions');

function readAcceptedFile(): unknown {
  return JSON.parse(
    fs.readFileSync(path.join(DECISIONS_DIR, '0120-accepted-advisories.json'), 'utf8')
  );
}

/**
 * Trimmed from a real `npm audit --json` run on this repository (2026-11-27): the shapes are the
 * producer's own. `via` holds an advisory object or the NAME of another vulnerable package, and
 * the package-level severity can be higher than an advisory's own (basic-ftp is `high`, one of
 * its advisories here is `moderate`).
 */
const REAL_AUDIT_SAMPLE = {
  auditReportVersion: 2,
  vulnerabilities: {
    'basic-ftp': {
      name: 'basic-ftp',
      severity: 'high',
      isDirect: false,
      via: [
        {
          source: 1243001,
          name: 'basic-ftp',
          dependency: 'basic-ftp',
          title:
            'basic-ftp: Quadratic-time CPU denial of service in Client.list() Unix directory-listing parser',
          url: 'https://github.com/advisories/GHSA-c475-qrg2-pj4r',
          severity: 'high',
          cwe: ['CWE-1333'],
          cvss: { score: 0, vectorString: null },
          range: '<=6.2.0',
        },
        {
          source: 1243002,
          name: 'basic-ftp',
          dependency: 'basic-ftp',
          title: 'basic-ftp: Uncaught TypeError in MLSD directory-listing parser',
          url: 'https://github.com/advisories/GHSA-5pm8-86m8-9m6r',
          severity: 'moderate',
          cwe: ['CWE-248'],
          cvss: { score: 5.3, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L' },
          range: '<=6.2.3',
        },
      ],
      effects: ['get-uri'],
      range: '<=6.2.3',
      nodes: ['node_modules/basic-ftp'],
      fixAvailable: { name: 'israeli-bank-scrapers', version: '6.7.1', isSemVerMajor: true },
    },
    'get-uri': {
      name: 'get-uri',
      severity: 'high',
      isDirect: false,
      via: ['basic-ftp'],
      effects: ['pac-proxy-agent'],
      range: '5.0.0 - 8.0.1',
      nodes: ['node_modules/get-uri'],
      fixAvailable: { name: 'israeli-bank-scrapers', version: '6.7.1', isSemVerMajor: true },
    },
    vite: {
      name: 'vite',
      severity: 'high',
      isDirect: false,
      via: [
        {
          source: 1242661,
          name: 'vite',
          dependency: 'vite',
          title: 'launch-editor: fs.existsSync() existence check can be bypassed on Windows',
          url: 'https://github.com/advisories/GHSA-587h-7wmj-h5pm',
          severity: 'high',
          cwe: ['CWE-77'],
          cvss: { score: 0, vectorString: null },
          range: '>=8.2.0 <=8.2.3',
        },
      ],
      effects: [],
      range: '8.2.0 - 8.2.2',
      nodes: ['node_modules/vite'],
      fixAvailable: true,
    },
    glob: {
      name: 'glob',
      severity: 'moderate',
      isDirect: false,
      via: [
        {
          source: 1243100,
          name: 'glob',
          dependency: 'glob',
          title: 'Glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal',
          url: 'https://github.com/advisories/GHSA-3g3m-2fjr-6pw4',
          severity: 'moderate',
          cwe: ['CWE-22'],
          cvss: { score: 0, vectorString: null },
          range: '>=9.0.0 <=14.0.1',
        },
      ],
      effects: ['jest-config'],
      range: '9.0.0 - 14.0.1',
      nodes: ['node_modules/glob'],
      fixAvailable: { name: 'jest', version: '29.7.0', isSemVerMajor: true },
    },
    'jest-config': {
      name: 'jest-config',
      severity: 'moderate',
      isDirect: false,
      via: ['glob'],
      effects: [],
      range: '>=30.0.0-alpha.1',
      nodes: ['node_modules/jest-config'],
      fixAvailable: true,
    },
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 3, critical: 0, total: 5 } },
};

const ACCEPTED: AcceptedAdvisory[] = [
  { id: 'GHSA-c475-qrg2-pj4r', severity: 'high', packages: ['basic-ftp'] },
  { id: 'GHSA-5pm8-86m8-9m6r', severity: 'moderate', packages: ['basic-ftp'] },
  { id: 'GHSA-3g3m-2fjr-6pw4', severity: 'moderate', packages: ['glob'] },
  { id: 'GHSA-jmr9-qjv8-65gv', severity: 'high', packages: ['extract-zip'] },
];

describe('the committed accepted list (DECISIONS #120)', () => {
  it('names the decision its file name carries', () => {
    // Nothing else reads this field, so a renumbered record could leave it stale unnoticed.
    const file = fs
      .readdirSync(DECISIONS_DIR)
      .find((name) => /^\d{4}-accepted-advisories\.json$/.test(name));
    expect(file).toBeDefined();
    const parsed = JSON.parse(fs.readFileSync(path.join(DECISIONS_DIR, file ?? ''), 'utf8')) as {
      decision?: unknown;
    };
    expect(parsed.decision).toBe(Number((file ?? '').slice(0, 4)));
  });

  it('parses: non-empty, unique, valid GHSA ids, severities and package names', () => {
    const list = parseAcceptedList(readAcceptedFile());
    expect(list.length).toBeGreaterThan(0);
    expect(new Set(list.map((entry) => entry.id)).size).toBe(list.length);
  });

  it('is accounted for in the decision record: every id is named there', () => {
    const list = parseAcceptedList(readAcceptedFile());
    const records = fs.readdirSync(DECISIONS_DIR).filter((name) => /^0120-.*\.md$/.test(name));
    expect(records).toHaveLength(1);
    const text = fs.readFileSync(path.join(DECISIONS_DIR, records[0] ?? ''), 'utf8');
    expect(idsMissingFrom(text, list)).toEqual([]);
  });
});

describe('parseAcceptedList', () => {
  const entry = { id: 'GHSA-c475-qrg2-pj4r', severity: 'high', packages: ['basic-ftp'] };

  it('accepts a well-formed list', () => {
    expect(parseAcceptedList({ advisories: [entry] })).toEqual([entry]);
  });

  it.each([
    ['not an object', 'x'],
    ['no advisories array', {}],
    ['an empty list', { advisories: [] }],
    ['an entry that is not an object', { advisories: ['GHSA-c475-qrg2-pj4r'] }],
    ['a malformed id', { advisories: [{ ...entry, id: 'GHSA-nope' }] }],
    ['a lower-case prefix', { advisories: [{ ...entry, id: 'ghsa-c475-qrg2-pj4r' }] }],
    ['an unknown severity', { advisories: [{ ...entry, severity: 'urgent' }] }],
    ['no packages', { advisories: [{ ...entry, packages: [] }] }],
    ['a non-string package', { advisories: [{ ...entry, packages: [3] }] }],
    ['a duplicated id', { advisories: [entry, entry] }],
  ])('throws on %s', (_label, input) => {
    expect(() => parseAcceptedList(input)).toThrow();
  });
});

describe('idsMissingFrom', () => {
  it('names an accepted id the record leaves out', () => {
    expect(idsMissingFrom('GHSA-c475-qrg2-pj4r only', ACCEPTED).sort()).toEqual([
      'GHSA-3g3m-2fjr-6pw4',
      'GHSA-5pm8-86m8-9m6r',
      'GHSA-jmr9-qjv8-65gv',
    ]);
  });
});

describe('parseAuditAdvisories', () => {
  it('lists each advisory object once and skips the chain names in via', () => {
    const found = parseAuditAdvisories(REAL_AUDIT_SAMPLE);
    expect(found.map((entry) => entry.id)).toEqual([
      'GHSA-3g3m-2fjr-6pw4',
      'GHSA-587h-7wmj-h5pm',
      'GHSA-5pm8-86m8-9m6r',
      'GHSA-c475-qrg2-pj4r',
    ]);
  });

  it("takes an advisory's own severity, not its package's", () => {
    const found = parseAuditAdvisories(REAL_AUDIT_SAMPLE);
    expect(found.find((entry) => entry.id === 'GHSA-5pm8-86m8-9m6r')?.severity).toBe('moderate');
  });

  it('lists an advisory reported under two packages once, at its highest severity', () => {
    const advisory = (severity: string): unknown => ({
      via: [{ name: 'x', url: 'https://github.com/advisories/GHSA-c475-qrg2-pj4r', severity }],
    });
    const found = parseAuditAdvisories({
      vulnerabilities: { a: advisory('moderate'), b: advisory('high') },
    });
    expect(found).toEqual([{ id: 'GHSA-c475-qrg2-pj4r', severity: 'high', package: 'x' }]);
  });

  it('ignores a via object whose url is not an advisory', () => {
    const found = parseAuditAdvisories({
      vulnerabilities: { a: { via: [{ url: 'https://example.com/x' }, {}] } },
    });
    expect(found).toEqual([]);
  });

  it('accepts a clean audit', () => {
    expect(parseAuditAdvisories({ vulnerabilities: {} })).toEqual([]);
  });

  it.each([
    ['not an object', null],
    ['no vulnerabilities', {}],
    ['a package without via', { vulnerabilities: { a: {} } }],
  ])('throws on %s', (_label, input) => {
    expect(() => parseAuditAdvisories(input)).toThrow();
  });
});

describe('compareAudit and renderComparison', () => {
  const found = parseAuditAdvisories(REAL_AUDIT_SAMPLE);

  it('sorts accepted-and-present, accepted-but-gone and new advisories', () => {
    const result = compareAudit(ACCEPTED, found);
    expect(result.stillPresent).toEqual([
      'GHSA-c475-qrg2-pj4r',
      'GHSA-5pm8-86m8-9m6r',
      'GHSA-3g3m-2fjr-6pw4',
    ]);
    expect(result.gone).toEqual(['GHSA-jmr9-qjv8-65gv']);
    expect(result.newFailing).toEqual([
      { id: 'GHSA-587h-7wmj-h5pm', severity: 'high', package: 'vite' },
    ]);
    expect(result.newOther).toEqual([]);
  });

  it('exits 1 when a new high advisory is not accepted', () => {
    expect(renderComparison(compareAudit(ACCEPTED, found)).exitCode).toBe(1);
  });

  it('exits 0 when every high advisory is accepted, even with a new moderate one', () => {
    const accepted = ACCEPTED.filter((entry) => entry.id !== 'GHSA-3g3m-2fjr-6pw4');
    const advisories = found.filter((entry) => entry.id !== 'GHSA-587h-7wmj-h5pm');
    const result = compareAudit(accepted, advisories);
    expect(result.newOther.map((entry) => entry.id)).toEqual(['GHSA-3g3m-2fjr-6pw4']);
    const { lines, exitCode } = renderComparison(result);
    expect(exitCode).toBe(0);
    expect(lines.join('\n')).toContain('below high (1), not a failure');
  });

  it('treats a critical advisory as failing', () => {
    const critical = [{ id: 'GHSA-c475-qrg2-pj4r', severity: 'critical', package: 'p' }];
    expect(compareAudit([], critical).newFailing).toHaveLength(1);
  });

  it('prints the three groups with their ids', () => {
    const text = renderComparison(compareAudit(ACCEPTED, found)).lines.join('\n');
    expect(text).toContain('Accepted and still present (3)');
    expect(text).toContain('Accepted but gone (1): remove these from the accepted list');
    expect(text).toContain('GHSA-jmr9-qjv8-65gv');
    expect(text).toContain('NEW and not accepted, high or critical (1)');
    expect(text).toContain('GHSA-587h-7wmj-h5pm  high  vite');
  });
});
