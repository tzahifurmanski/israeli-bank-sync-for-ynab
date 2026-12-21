/**
 * Scenario root — the temp-directory fixture every `*.scenario.test.ts` file
 * builds. One `makeScenario` call per `it` (never shared):
 * a fresh `mkdtemp`'d directory laid out exactly like the real project root
 * (`config/`, `data/sessions/`), a fresh `FakeYnab`/`FakeScraper` pair, and the
 * pinned clock (`pinClock()`, released in the caller's `afterEach`).
 *
 * `current.root`/`current.ynab` are the `vi.hoisted` holders every scenario file
 * declares at module scope (per the `@/lib/project-root` / `@/lib/ynab` mocks —
 * see A.1's per-file boilerplate) — `makeScenario` sets them so the mocked
 * modules resolve to THIS scenario's temp root/FakeYnab for the rest of the `it`.
 */
import { mkdtemp, mkdir, readFile, readdir, rm as fsRm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { whenSessionPruneSettled } from '@/lib/session-store';
import { recordYnabAcknowledgement } from '@/lib/ynab-acknowledgement';
import type { SyncSession } from '@sync/types';
import type { JobSpec } from '@sync/sync-events';
import { pinClock, unpinClock } from './clock';
import {
  SEED_PROVIDER_RULES,
  SEED_CATEGORY_RULES,
  SEED_PAYEE_ALIASES,
  type ScenarioAccountsJson,
} from './seeds';
import { FakeYnab, makeBudget, type FakeYnabOptions } from './fake-ynab';
import { FakeScraper } from './fake-scraper';
import { makeJobSpec, runSync, type RunSyncResult } from './run-sync';

/** The mutable holders a scenario test file's `vi.mock('@/lib/project-root'|'@/lib/ynab', …)`
 *  factories close over — see A.1's per-file boilerplate. */
export interface ScenarioCurrent {
  root: string;
  ynab: unknown;
}

/** No `providerRules`/`categoryRules`/`aliases`/`budget` knobs: no A1 or A2 scenario ever
 *  overrides the seed content or the starting budget (§A.3 only ever passes `ynabOptions` and
 *  `accountsJson`) — add a knob when a scenario needs one. */
export interface MakeScenarioOptions {
  accountsJson?: ScenarioAccountsJson;
  ynabOptions?: FakeYnabOptions;
}

export interface Scenario {
  root: string;
  configDir: string;
  dataDir: string;
  sessionsDir: string;
  ynab: FakeYnab;
  scraper: FakeScraper;
  /** A `JobSpec` rooted at this scenario's `sessionsDir` (one account, `MAX_ACCOUNT`, unless
   *  `over` overrides it). */
  spec(over?: Partial<JobSpec>): JobSpec;
  /** Run `runSyncJob` against `spec ?? this.spec()`, injected with this scenario's
   *  `FakeScraper`/`FakeYnab`. */
  sync(spec?: JobSpec): Promise<RunSyncResult>;
  /** RAW `JSON.parse` of `data/sessions/<id>.json` — NEVER `loadSession` (which heals). */
  readSession(id: string): Promise<SyncSession>;
  /** RAW `JSON.parse` of any file under the scenario root, given a path relative to it. */
  readJson<T>(rel: string): Promise<T>;
  /** Whether a file exists, given a path relative to the scenario root. */
  exists(rel: string): Promise<boolean>;
  /** Session ids currently on disk (basenames under `data/sessions`, minus `.json`), sorted. */
  listSessionFiles(): Promise<string[]>;
  /** Delete a file, given a path relative to the scenario root — the ledger-removal "escape
   *  hatch" a scenario exercises directly. */
  rm(rel: string): Promise<void>;
  /** Write arbitrary JSON to `config/<name>` — e.g. a broken/overriding live rules file. */
  writeConfig(name: string, obj: unknown): Promise<void>;
  /** Remove the whole scenario root. Called in the test file's `afterEach`, alongside
   *  `unpinClock()`. */
  cleanup(): Promise<void>;
}

export async function makeScenario(
  current: ScenarioCurrent,
  opts: MakeScenarioOptions = {}
): Promise<Scenario> {
  const root = await mkdtemp(path.join(tmpdir(), 'ynab-scenario-'));
  const configDir = path.join(root, 'config');
  const dataDir = path.join(root, 'data');
  const sessionsDir = path.join(dataDir, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(configDir, { recursive: true });

  // The rules go in as the LIVE files: the loaders never read a `*.example.json` template
  // (DECISIONS #92). The aliases stay a template on purpose: its one alias must never apply.
  await writeJsonAtomic(path.join(configDir, 'provider-rules.json'), SEED_PROVIDER_RULES);
  await writeJsonAtomic(path.join(configDir, 'category-rules.json'), SEED_CATEGORY_RULES);
  await writeJsonAtomic(path.join(configDir, 'payee-aliases.example.json'), SEED_PAYEE_ALIASES);
  if (opts.accountsJson) {
    await writeJsonAtomic(path.join(configDir, 'accounts.json'), opts.accountsJson);
  }
  // The person has acknowledged YNAB's third-party notice (DECISIONS #158), as on any machine
  // past its first start; a scenario about the notice itself removes the file.
  await recordYnabAcknowledgement(new Date(), root);

  const ynab = new FakeYnab(makeBudget(), opts.ynabOptions);
  const scraper = new FakeScraper();

  current.root = root;
  current.ynab = ynab;
  pinClock();

  return {
    root,
    configDir,
    dataDir,
    sessionsDir,
    ynab,
    scraper,
    spec(over) {
      return makeJobSpec(sessionsDir, over);
    },
    async sync(spec) {
      return runSync({ configDir, dataDir }, spec ?? makeJobSpec(sessionsDir), { scraper, ynab });
    },
    async readSession(id) {
      const raw = await readFile(path.join(sessionsDir, `${id}.json`), 'utf-8');
      return JSON.parse(raw) as SyncSession;
    },
    async readJson<T>(rel: string) {
      const raw = await readFile(path.join(root, rel), 'utf-8');
      return JSON.parse(raw) as T;
    },
    async exists(rel) {
      try {
        await access(path.join(root, rel));
        return true;
      } catch {
        return false;
      }
    },
    async listSessionFiles() {
      let files: string[];
      try {
        files = await readdir(sessionsDir);
      } catch {
        return [];
      }
      return files
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -'.json'.length))
        .sort();
    },
    async rm(rel) {
      await fsRm(path.join(root, rel), { force: true });
    },
    async writeConfig(name, obj) {
      await writeJsonAtomic(path.join(configDir, name), obj);
    },
    async cleanup() {
      await fsRm(root, { recursive: true, force: true });
    },
  };
}

/** Pair `makeScenario(...)` with `unpinClock()` — the standard `afterEach` for a scenario test. */
export async function cleanupScenario(s: Scenario): Promise<void> {
  // An import or a close starts a background retention prune (DECISIONS #125): let it finish
  // inside this scenario's root, never in the next one's.
  await whenSessionPruneSettled();
  await s.cleanup();
  unpinClock();
}
