# Changelog entries

What changed since the last release, one file per change, so that two pull requests never edit the
same lines of `CHANGELOG.md`.

A change that a user can see adds `<ticket>.<kind>.md`, for example `82.added.md`:

- **ticket** is the number of the issue, or of the pull request when there is no issue. A second
  file for the same ticket and kind gets a word: `82-sync-screen.added.md`.
- **kind** is `added`, `changed`, `deprecated`, `removed`, `fixed` or `security`.
- The text is a list, written for a user: `- ` starts each entry, two spaces start each further
  line, and there is no heading and no blank line.

`npm run changelog` prints all of them. A release moves them into `CHANGELOG.md` and deletes the
files: `npm run changelog -- --release 1.1.0`.
