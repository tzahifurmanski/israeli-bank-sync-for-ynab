/**
 * Demo mode's boot step (DECISIONS #129), run first by `bootServer` (`./server-boot.ts`), before
 * the log file, the credential load and any request.
 *
 * SERVER-ONLY (reads files, patches `node:net`). When the switch is on it, in order:
 *   1. installs the network guard on this process (`@sync/demo-net-guard`): from here on the
 *      server cannot connect anywhere but this machine;
 *   2. checks the project root is the temporary root the demo launcher created
 *      (`getProjectRoot()` → `assertDemoRoot`);
 *   3. checks the YNAB stand-in address is the loopback one the launcher recorded there, with
 *      the demo token (`demoYnabBaseUrl`);
 *   4. checks no OneZero certificate file but the demo root's own is named
 *      (`YNAB_SYNC_ONEZERO_CLIENT_PEM`, DECISIONS #119): the server's OneZero check before a
 *      sync then reads the demo's throwaway pair, never the user's.
 * A failed check throws, and `bootServer` stops the server: a demo that cannot prove it is
 * isolated never serves a page. When the switch is off this does nothing at all.
 */
import {
  DEMO_BUILD_SENTINEL,
  DEMO_YNAB_TOKEN,
  demoYnabBaseUrl,
  isDemoMode,
  readDemoMarker,
} from '@sync/demo-mode';
import path from 'path';
import { installDemoNetGuardInProcess } from '@sync/demo-net-guard';
import { logEventAtExit } from '@sync/log-file';
import { ONE_ZERO_CLIENT_PEM_ENV } from '@sync/onezero-client-pem';
import { getProjectRoot } from './project-root';

/** `false` when demo mode is off; otherwise the boot line to log (it names the build sentinel). */
export async function bootDemoMode(): Promise<string | false> {
  if (!isDemoMode()) return false;
  // Its exit report goes through the log writer (DECISIONS #125), into the demo root's log file.
  await installDemoNetGuardInProcess('server', {
    report: (line, refused) =>
      refused > 0
        ? logEventAtExit('demo.network_refused', {
            msg: line,
            code: 'DEMO_NETWORK_REFUSED',
            attrs: { count: refused },
          })
        : logEventAtExit('demo.network_report', { msg: line }),
  });
  const root = getProjectRoot();
  demoYnabBaseUrl(process.env, DEMO_YNAB_TOKEN, readDemoMarker(root));
  const pem = process.env[ONE_ZERO_CLIENT_PEM_ENV];
  if (pem !== undefined && pem !== path.join(root, 'config', 'onezero-client.pem')) {
    throw new Error(
      `demo mode uses only its own OneZero certificate file: leave ${ONE_ZERO_CLIENT_PEM_ENV} unset`
    );
  }
  return `[demo] ${DEMO_BUILD_SENTINEL}: invented data in ${root}, network limited to this machine`;
}
