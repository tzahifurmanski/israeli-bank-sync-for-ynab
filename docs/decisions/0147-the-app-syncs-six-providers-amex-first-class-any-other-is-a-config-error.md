# 147. The app syncs six providers, Amex first-class; any other is a config error

- **Status:** Active
- **Date:** 2026-11-29
- **Area:** Providers and patches
- **Amends:** [#122](0122-config-errors-name-the-file-the-place-and-the-fix.md), [#129](0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md)

**Context.** Before publication, YNA-213 found that the app said more than it did about its
providers:
- The README and `docs/STATUS.md` called Amex "accepted in the configuration". The worker could
  sign in to it (it was in `INTERACTIVE_PROVIDERS` and shared Isracard's lane, [#102](0102-sync-every-bank-at-once-one-lane-per-bank.md)),
  but `PROVIDER_KEYS` had no `amex`, so `toProviderKey('amex')` was null. The dashboard and the
  sync plan skip a null provider, so an Amex account had no tile and no row on `/sync`.
  `provider-registry-agreement.test.ts` pinned that as a deliberate exception.
- `config/accounts.schema.json` accepted all seventeen providers of `israeli-bank-scrapers`. An
  account mapped to one the app cannot sync, such as Bank Leumi, passed validation and then
  vanished from the dashboard without a word. Only the worker refused it, and only when a sync
  reached it.
- The bank-failure issue form offered all seventeen, and the `israeli_banks_list_providers`
  MCP tool called them all "supported".

**Decision.**
- **One list.** `SYNC_PROVIDERS` in `src/sync/sync-providers.ts` is what the app syncs:
  `hapoalim`, `oneZero`, `max`, `visaCal`, `isracard`, `amex`. It is checked against, not copied:
  - `provider-registry-agreement.test.ts` holds the schema's enum equal to it (in order),
    `HEADLESS_PROVIDERS` ∪ `INTERACTIVE_PROVIDERS` and the dashboard keys equal to it, and each
    of its members to a library provider.
  - `src/ci/community-docs.test.ts` holds the bank-failure dropdown equal to it, the README's
    "Supported providers" table to one row per member, its "Not supported" line to every other
    library provider, and `docs/STATUS.md`'s table to the same keys.
  - The worker's `canSignIn` is `isSyncProvider`. Its "cannot sync provider" refusal stays as
    the backstop, a `config` error as before.
- **Amex is first-class.** `PROVIDER_KEYS` is keyed by the `SYNC_PROVIDERS` spelling and
  declared `satisfies Record<SyncProvider, string>`, and `ProviderKey` is derived from it, so a
  provider added to the list without a key, or a key without a tile, is a type error. Amex has
  the `amex` key, an "AX" tile on its own gradient (`pv-amex`), and the same tile on the session
  cards. Its sync plan, its lane (Isracard's), its visible window and its three-month windows
  were already in place and are unchanged.
- **Any other provider is a config error, before a sync.** The schema's enum is the six. An
  account mapped to another provider makes `config/accounts.json` invalid through the one
  validator ([#122](0122-config-errors-name-the-file-the-place-and-the-fix.md)): the dashboard
  shows the file as unusable with the reason, and a sync fails as one job-level `config` error.
  `ENUM_WORDS` in `config-files.ts`, keyed by the enum's place in its schema, words it as "must
  be a provider the app syncs (hapoalim, oneZero, max, visaCal, isracard or amex): the app cannot
  sync another bank or card, so remove the account or change its provider". The list comes from
  the schema, never from the file. A short enum with no words of its own now always lists its
  values; the six-value cap and its "values the schema lists" fallback are gone, since no schema
  has a longer enum.
- **Honest documents.** The README says which banks the library knows and the app does not
  sync. The issue form offers the six. The MCP server keeps the library's whole list, because it
  calls the library directly, but its list tool and README say the list is the library's and
  that the app syncs only some of it. Amex stays "never run against a real account".
- **The demo has one Amex card** (`Amex - 7105 (Sam)`, login `Demo-Amex`, two invented rows), so
  it shows six accounts and one interactive provider. The demo bank opens no window, so in a demo
  the sync screen's browser heads-up says a real sync opens a Chromium window for Amex and that
  nothing opens now.

**Alternatives considered.**
- *Keep accepting every library provider and warn on the dashboard.* Rejected: the account
  would still sync to nothing, and a warning on one screen is easy to miss. The app's rule is
  that a file it cannot act on is named as unusable ([#122](0122-config-errors-name-the-file-the-place-and-the-fix.md)).
- *Make one unsupported mapping fail only that account.* Rejected for now: the schema is the
  validator, and a schema failure makes the file unusable. A per-account failure would need a
  second check outside the schema.
- *Drop Amex instead of finishing it.* Rejected: everything but the tile was already in place,
  on Isracard's code and lane.
- *Narrow the MCP server to the six too.* Rejected: it is a thin wrapper over the library that
  an agent may use for any bank, and nothing in it depends on the app's tiles or lanes.

**Consequences.**
- Adding a provider to the app is one entry in `SYNC_PROVIDERS` plus what the guards then ask
  for: the schema's enum, a dashboard key and tile, a place in `HEADLESS_PROVIDERS` or
  `INTERACTIVE_PROVIDERS`, the issue form, the README table and line, and `docs/STATUS.md`.
- A live `config/accounts.json` with any other provider no longer loads, where it loaded before
  with that account hidden. Such a file must drop or remap that account first.
- Amex is still unverified against a real account; the first real Amex sync is its check.
- The README's demo screenshots and recording were made again from a running demo
  (`scripts/demo-screenshots.ts`, `scripts/demo-recording.ts`) and show the six accounts.
