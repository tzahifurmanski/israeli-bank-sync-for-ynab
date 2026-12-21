# Lessons learned

The engineering lessons from this project's incidents that are most likely to help someone else.
Each is a rule, then the mechanism of the incident that taught it. Several rules in
[AGENTS.md](../AGENTS.md) come from here; the decision records cited hold the full story.

## Concurrency and state

- **A lock must hold the read as well as the write.** Saving a session took the per-session lock
  for the file write alone, while every route that changed a session loaded it unlocked, worked
  for seconds (an import's YNAB calls) and then saved. A row edit in between was overwritten and
  stamped as imported. The fix was one `mutateSession(id, fn)` that holds the lock from read to
  write; when you add a lock, look for load and save calls taken under separate acquisitions.
- **A check-then-act that awaits between the check and the act is not a guard.** The
  one-job-at-a-time rule checked for a running job and registered the new one only after an
  `await`, so two requests inside that window both passed and both spawned a worker. The same
  shape appeared without any `await`: a token's freshness was checked in one loop and the token
  spent in a later one, so two accounts sharing it both passed. Reserve the slot synchronously,
  in the pass that decides, and release it in a `catch`, with a test for the release.
- **When rows compete for matches, settle the strongest claims for every row before any weaker
  one, and test every input order.** The matcher gave each bank row its turn at "exact import id,
  then date and amount". A new charge listed before an already imported charge of the same amount
  took that one's YNAB transaction by date and amount, and the real owner was then refused as a
  duplicate. A pre-pass that reserves every exact match fixes the class, and a permutation test of
  the input rows is the test that would have found it (DECISIONS #70).
- **A fallback that is safe for a reader can destroy data for a writer.** The ledger loader
  returned an empty ledger for any file it could not use, so a broken file never blocked a sync.
  The capture path used the same loader and wrote the result back, turning "fall back to empty"
  into "replace the only copy with an empty one"; a lenient parser that drops unknown entries does
  the same to the part it drops. A read-modify-write needs three answers where a reader needs one
  (no file, an unusable file, an unreadable file), and the shipped fix removed the exported write
  so the unsafe pairing cannot be typed (DECISIONS #69).
- **A failed call to an outside tool is not proof that nothing changed.** The first crash-safe
  write of the credentials note undid every failed step at once and reported "nothing was
  changed". But the 1Password CLI can exit non-zero after its change has landed, and undoing a
  create that landed leaves two notes with one title, which the next start cannot read. Every
  failed step is now followed by a listing, and the write acts on what the vault holds
  (DECISIONS #130).

## Test design

- **A test is evidence only once it has gone red with the behaviour removed.** An end-to-end test
  of a recovery button passed with the click deleted, because a background poll healed the mocked
  state by itself. A rejection test wrapped in `try`/`catch` passed when nothing threw, because the
  catch swallowed its own failure. A guard test built its fixture through a store that already
  filtered the bad value, so the guard under test never ran. Delete the behaviour, watch the test
  fail, and treat a mutation that leaves every test green as a finding.
- **A fake API answers everything it is asked; the real one may not.** The reconcile gate summed
  an account's rows and compared the total with YNAB's cleared balance. Every test passed, because
  the fake listed every row it held. The real API, asked with no `since_date`, lists only about
  the last year, so the first real account with older history was refused. When code needs all
  of something, ask for all of it explicitly, and make the fake answer the way the real API does.
- **Build fixtures from what the producer really emits.** The date conversion added a fixed two
  hours, and its fixtures were invented to fit; the scrapers actually stamp the host's local
  midnight, so every summer transaction was dated a day early, hidden for months by a ±1-day
  matching tier. A timeout test built a plain `Error` named `TimeoutError`, while the real
  `AbortSignal.timeout` rejects with a `DOMException` that is not `instanceof Error` inside
  Jest's sandbox. Measure the producer with a short script and paste the shapes into the test.
- **Tests that pin what each step accepts do not pin the order of the steps.** After the match
  tiers became one ordered list, six of the eight adjacent swaps left every unit test green,
  although a random differential harness showed five of them changing results. Every tier test
  offered candidates for that tier alone, so none asked which of two tiers wins. One test per
  adjacent pair now does, and the harness missed the sixth pair because its generator never built
  that combination: a random comparison is evidence only for the inputs it can build
  (DECISIONS #133).
- **A sweep proves only the inputs it ranges over, and a test whose answer depends on the date
  must pin the clock.** A comment said every day of three years had been swept, which was true for
  one fetch window; at twice the window cap the splitter chained windows from a month-clamped end
  and produced an extra one-day window, one more bank sign-in. The only test above the cap read
  the real clock, so it failed on one day of the month in an unrelated pull request. Sweep
  everything the interface can send, and test the real function in the user's time zone
  (DECISIONS #82).
- **A test that passes only on retry is a product bug until proven otherwise.** The first CI run
  of the end-to-end suite reported two flaky tests; their first attempts showed a truncated JSON
  file, a real race between a non-atomic session write and a read. `failOnFlakyTests` now turns a
  pass-on-retry red. When a flake does need explaining, record the state at the moment it fails
  before accepting a story: one ticket's plausible cause turned out to be an event fired before a
  React effect had registered its listener.
- **Under Jest, a `PATH` set in a test does not reach a child process.** A test put a stub `op` on
  `process.env.PATH` and ran `op`; Jest gives each test file a copy of `process.env`, while
  `child_process` resolves the command against the real one, so the machine's real 1Password CLI
  ran. Call a stub by its absolute path. In the same sandbox an error built in Node's own realm is
  not `instanceof Error`, so read errors by their shape.

## Rules that must hold everywhere

- **A rule that each caller must opt into is enforced nowhere.** An optional `{ categories }`
  parameter added an income-only policy to the approval rule, and no web call site passed it. The
  same-origin check was called by every mutating route and by no GET route, because "mutating" was
  the category in mind. Put a check that applies to everything where every request passes, and
  where each caller must also make it, let a test read every caller's source (DECISIONS #68).
- **A security check is proven only by traffic the framework really delivers.** The DNS-rebinding
  defence read the host from `request.url`, and its unit test built that URL by hand. Under Next
  the URL is built from the server's own configuration, so the check passed every request for
  weeks beside a green test; one request with a foreign `Host` header showed it. Next's image
  optimiser also relays a request to a route with every header stripped, so "no browser headers"
  does not mean "not a browser". Have such a change reviewed adversarially with the framework's
  source at hand, and keep one test that sends real traffic (DECISIONS #68, #74).

## Processes, timers and signals

- **End a process explicitly, after its output has flushed.** A finished sync worker stayed
  alive for tens of seconds because the scraper library never clears the timeout behind a wait
  that succeeded. A bare `process.exit` is no fix: behind an unread pipe on macOS it lost every
  queued line. The opposite trap also bit: a timer marked `unref` that is the only pending work
  lets the process exit with code 0 mid-run, which an in-process test with fake timers cannot see.
  A lifecycle change needs a test on a real process (DECISIONS #132).
- **A launcher CLI that runs your script in a child changes how signals reach it.** The server
  started the worker through the `tsx` CLI, which relays signals with a short acknowledgement
  window, re-sends them and kills a slow child. A loaded worker got a cancel twice and died by the
  second signal while exiting, and the same supervisor had silently disabled the worker's
  parent-process check. Spawn the runtime itself (`node --import`), and let a test call the same
  function production uses rather than copy its command (DECISIONS #81).
- **A process-group kill reaches only the processes that stayed in the group.** Comments and
  decisions said that killing the worker's group also ended Puppeteer's Chromium. Puppeteer
  launches the browser detached, in a group of its own, so a killed worker left it running; one
  `ps -o pid,pgid,ppid` would have shown it. Read the group before writing that a kill reaps a
  process, and prefer a channel that ends the child with its parent, such as Chromium's
  `--remote-debugging-pipe` (DECISIONS #84, #85).

## Caches and patches

- **A patch changes files, not the version, and build caches key on the version.** After the
  scraper patch changed, the installed files were right and the server bundle was stale: webpack's
  persistent cache treats `node_modules` as fixed per version. A cache can also hide a fetch: a
  build meant to prove it needed no network passed offline because the cache still held what an
  earlier build had downloaded. Make the patch files build dependencies, and prove a clean build
  from an empty build directory (DECISIONS #88, #93).
- **A warning is not a block: measure an install the way a stranger runs it.** Three documents said
  npm's allow-scripts held Puppeteer's postinstall, because every `npm install` printed that the
  script was "not yet covered by allowScripts". With `strict-allow-scripts` off, npm's default, the
  script runs after that notice. A plain `npm install` in a fresh clone ran it and tried to download
  Puppeteer's Chrome; the installs that had seemed to prove the claim all set
  `PUPPETEER_SKIP_DOWNLOAD`. Time and read a first run from a fresh clone, with nothing set
  (DECISIONS #144). The fix was a project file Puppeteer reads itself (`.puppeteerrc.cjs`), proved
  the same way: a plain install in a fresh clone, an empty Puppeteer cache afterwards (DECISIONS
  #145).

## Gates, merges and agents

- **Audit a gate by what it produces, not by its exit status.** The automated review was green on
  every pull request for months and had never posted a comment: its prompt lacked the flag the
  review command needs before it posts, and its token could not write. The green runs carried the
  most permission denials, because green only meant the agent gave up quietly. One query for the
  comments on recent pull requests settled it. The same habit applies to cost: a mean over CI runs
  was dominated by one hung run of five hours, which a timeout cap removed (DECISIONS #30, #39).
- **A clean merge is not semantic integration.** Two pull requests merged minutes apart without a
  textual conflict: one added an income-only category rule to every place a category was assigned,
  the other added a new place (propagation), which spread an income category onto expenses. When
  parallel changes touch shared rules, ask what each should know about the other, and run the
  cross-layer scenario suite on the merged tree.
- **An agent's account of its own work is a claim; ask for the evidence.** An implementer cut off
  mid-task had reported its tests red, but they were red against the original code and its
  uncommitted change was an unused helper. Ask for the failing test output from before the fix,
  re-verify any unfinished work against the original code, and have a separate reviewer with
  fresh context read the diff: such reviews caught a broken build and a race that the
  implementer's own review missed.
