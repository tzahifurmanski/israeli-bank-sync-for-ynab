/**
 * Accepted `npm audit` advisories (DECISIONS #120), the pure half. `scripts/audit-accepted.ts` is
 * the thin CLI a maintainer runs by hand; it is never a CI step (CI cannot act on an advisory
 * that only an upstream release clears, and a newly published advisory must not turn a pull
 * request red).
 *
 * The accepted ids live in `docs/decisions/0120-accepted-advisories.json`. This module parses
 * that list and the output of `npm audit --json`, and sorts every advisory into three groups:
 * accepted and still present, accepted but gone, and new and not accepted. Only a NEW advisory
 * of high or critical severity makes the check fail; a new moderate one is listed, not failed.
 *
 * Malformed input throws: silence would read as "nothing new".
 */
import { isRecord } from '../credentials/op-exec.js';

export const GHSA_ID = /^GHSA(-[2-9cfghjmpqrvwx]{4}){3}$/;

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  info: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
};

/** The least severe advisory that fails the check when it is new and not accepted. */
export const FAILING_SEVERITY = 'high';

export interface AcceptedAdvisory {
  id: string;
  severity: string;
  packages: string[];
}

export interface AuditAdvisory {
  id: string;
  severity: string;
  /** The package the advisory is filed against. */
  package: string;
}

export interface AuditComparison {
  /** Accepted ids the audit still reports. */
  stillPresent: string[];
  /** Accepted ids the audit no longer reports: remove them from the list. */
  gone: string[];
  /** Advisories at high or critical severity that are not on the accepted list. */
  newFailing: AuditAdvisory[];
  /** New advisories below high severity: reported, not failed. */
  newOther: AuditAdvisory[];
}

/** Parses the accepted list. Throws on a malformed, empty or duplicated list. */
export function parseAcceptedList(raw: unknown): AcceptedAdvisory[] {
  if (!isRecord(raw) || !Array.isArray(raw.advisories)) {
    throw new Error('accepted list: expected an object with an "advisories" array');
  }
  const seen = new Set<string>();
  const list = raw.advisories.map((entry: unknown, index: number): AcceptedAdvisory => {
    if (!isRecord(entry)) throw new Error(`accepted list: entry ${index} is not an object`);
    const { id, severity, packages } = entry;
    if (typeof id !== 'string' || !GHSA_ID.test(id)) {
      throw new Error(`accepted list: entry ${index} has no valid GHSA id`);
    }
    if (typeof severity !== 'string' || !(severity in SEVERITY_RANK)) {
      throw new Error(`accepted list: ${id} has no known severity`);
    }
    if (
      !Array.isArray(packages) ||
      packages.length === 0 ||
      !packages.every((name): name is string => typeof name === 'string' && name !== '')
    ) {
      throw new Error(`accepted list: ${id} needs a non-empty list of package names`);
    }
    if (seen.has(id)) throw new Error(`accepted list: ${id} appears twice`);
    seen.add(id);
    return { id, severity, packages };
  });
  if (list.length === 0) throw new Error('accepted list: no advisories');
  return list;
}

/** The GHSA id at the end of an advisory URL, or `undefined` for anything else. */
function ghsaOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  const id = url.slice(url.lastIndexOf('/') + 1);
  return GHSA_ID.test(id) ? id : undefined;
}

/**
 * Every advisory in `npm audit --json` output. The `via` array of each vulnerable package holds
 * either an advisory object or the NAME of another vulnerable package (a dependency chain), and
 * only the objects are advisories. One advisory can appear under several packages; it is listed
 * once, at the most severe level seen.
 */
export function parseAuditAdvisories(raw: unknown): AuditAdvisory[] {
  if (!isRecord(raw) || !isRecord(raw.vulnerabilities)) {
    throw new Error('npm audit output: expected an object with "vulnerabilities"');
  }
  const found = new Map<string, AuditAdvisory>();
  for (const [name, vulnerability] of Object.entries(raw.vulnerabilities)) {
    if (!isRecord(vulnerability) || !Array.isArray(vulnerability.via)) {
      throw new Error(`npm audit output: ${name} has no "via" list`);
    }
    for (const via of vulnerability.via as unknown[]) {
      if (!isRecord(via)) continue;
      const id = ghsaOf(via.url);
      if (id === undefined) continue;
      const severity = typeof via.severity === 'string' ? via.severity : 'info';
      const known = found.get(id);
      if (
        known === undefined ||
        (SEVERITY_RANK[severity] ?? 0) > (SEVERITY_RANK[known.severity] ?? 0)
      ) {
        found.set(id, { id, severity, package: typeof via.name === 'string' ? via.name : name });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function failsCheck(severity: string): boolean {
  return (SEVERITY_RANK[severity] ?? 0) >= (SEVERITY_RANK[FAILING_SEVERITY] ?? 3);
}

export function compareAudit(
  accepted: readonly AcceptedAdvisory[],
  advisories: readonly AuditAdvisory[]
): AuditComparison {
  const acceptedIds = new Set(accepted.map((entry) => entry.id));
  const presentIds = new Set(advisories.map((entry) => entry.id));
  const fresh = advisories.filter((entry) => !acceptedIds.has(entry.id));
  return {
    stillPresent: accepted.filter((entry) => presentIds.has(entry.id)).map((entry) => entry.id),
    gone: accepted.filter((entry) => !presentIds.has(entry.id)).map((entry) => entry.id),
    newFailing: fresh.filter((entry) => failsCheck(entry.severity)),
    newOther: fresh.filter((entry) => !failsCheck(entry.severity)),
  };
}

/** The accepted ids a decision record's text never mentions. */
export function idsMissingFrom(
  recordText: string,
  accepted: readonly AcceptedAdvisory[]
): string[] {
  return accepted.filter((entry) => !recordText.includes(entry.id)).map((entry) => entry.id);
}

/** The report the script prints, and the exit code: 1 only when a new high or critical exists. */
export function renderComparison(result: AuditComparison): { lines: string[]; exitCode: number } {
  const lines: string[] = [];
  lines.push(`Accepted and still present (${result.stillPresent.length}):`);
  for (const id of result.stillPresent) lines.push(`  ${id}`);
  lines.push(`Accepted but gone (${result.gone.length}): remove these from the accepted list`);
  for (const id of result.gone) lines.push(`  ${id}`);
  lines.push(`NEW and not accepted, high or critical (${result.newFailing.length}):`);
  for (const entry of result.newFailing)
    lines.push(`  ${entry.id}  ${entry.severity}  ${entry.package}`);
  if (result.newOther.length > 0) {
    lines.push(`New and not accepted, below high (${result.newOther.length}), not a failure:`);
    for (const entry of result.newOther)
      lines.push(`  ${entry.id}  ${entry.severity}  ${entry.package}`);
  }
  return { lines, exitCode: result.newFailing.length > 0 ? 1 : 0 };
}
