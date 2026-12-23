/**
 * Shared recording fake for the injectable `OpExec` (`src/credentials/op-exec.ts`), driven by a
 * queue of canned responses/throws, so the `op-*.test.ts` files do not carry copies. Not a
 * `.test.ts` file itself: excluded from coverage via `src/jest.config.js`'s `!**\/test-support/**`.
 */

export interface RecordedCall {
  cmd: string;
  args: string[];
  input?: string;
}

export function fakeExec(responses: Array<string | Error>): {
  exec: (cmd: string, args: string[], input?: string) => string;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let i = 0;
  return {
    calls,
    exec: (cmd: string, args: string[], input?: string): string => {
      calls.push(input === undefined ? { cmd, args } : { cmd, args, input });
      const response = responses[i];
      i += 1;
      if (response === undefined) {
        throw new Error(`fakeExec: no canned response for call #${i} (${cmd} ${args.join(' ')})`);
      }
      if (response instanceof Error) {
        throw response;
      }
      return response;
    },
  };
}

/**
 * What one `op item list --format json` entry carries besides the id and title, as measured
 * against op 2.x on 2026-11-28: `additional_information` can hold a login's username, so a
 * listing must be parsed for the id and title only and never shown.
 */
export const FAKE_LIST_EXTRA = {
  additional_information: 'alex@listing.invalid',
  category: 'SECURE_NOTE',
  version: 3,
  created_at: '2026-01-01T00:00:00Z',
};
