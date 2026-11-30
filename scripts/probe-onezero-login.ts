/**
 * scripts/probe-onezero-login.ts — what does a OneZero login use up?
 *
 * WHY THIS EXISTS
 * 2026-09-30: after an in-app token refresh exactly ONE OneZero login succeeded. `--run`
 * measured why (DECISIONS #66): the stored OTP token is spent by `/getIdToken`.
 * 2026-11-14: upstream PRs #1177 and #1209 report that the `idToken` `/getIdToken` returns
 * lives about ten years and that the real app reuses it with `/sessions/token`. `--otp`
 * measures that (DECISIONS #94): one phone call, then one `/getIdToken` and TWO
 * `/sessions/token` mints with the same `idToken`.
 *
 * Output is value-free: HTTP status, `errorResponse.type` and KEY names
 * (`describeOneZeroResponse`), and for a token only its JWT claim NAMES, a code-shaped
 * `tokenType` and its lifetime in days (`describeOneZeroToken`).
 *
 * USAGE
 *   npx tsx scripts/probe-onezero-login.ts          → prints this plan; NO network, NO op.
 *   npx tsx scripts/probe-onezero-login.ts --run    → one `op read` of the credentials note,
 *     then ONE login exactly as patched one-zero.js does it with the stored token.
 *     ⚠️ A successful run is a real login; a legacy OTP token is spent by it.
 *   npx tsx scripts/probe-onezero-login.ts --otp    → one `op read`, then a PHONE CALL
 *     (CALL_OTP to the note's `phone`); type the code at the prompt. Nothing is saved: the
 *     tokens live only in this process.
 *
 * SAFETY: never prints a value, never writes to 1Password, and every error goes through
 * `describeError` (redacted) with the bundle's values and every new token registered first.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { loadCredentialBundle, collectSecretValues } from '../src/credentials/credential-store.js';
import { resolveCredentialItemName } from '../mcp-servers/israeli-banks/src/types.js';
import {
  describeOneZeroResponse,
  describeOneZeroToken,
  isOneZeroIdToken,
  ONEZERO_IDENTITY_URL,
  requestOneZeroOtp,
  resultField,
  verifyOneZeroOtp,
} from '../src/sync/onezero-otp.js';
import { oneZeroMtlsFetch } from '../src/sync/onezero-mtls-fetch.js';
import {
  loadOneZeroClientCertForApp,
  pinOneZeroClientPemPath,
} from '../src/sync/onezero-client-pem.js';
import { describeError, registerSecretValues } from '../src/sync/redact.js';

/** Delay between the two `/sessions/token` mints of `--otp` (#66 saw the OTP token refused 2 s after its one login). */
const SECOND_MINT_DELAY_MS = 5_000;

const PLAN = `probe-onezero-login — dry run (no network, no 1Password).
--run  1. op read the credentials note (one 1Password prompt); pick the oneZero item named
          by config/accounts.json (default "OneZero").
       2. if the stored otpLongTermToken is an idToken JWT:
            POST ${ONEZERO_IDENTITY_URL}/sessions/token  { idToken, pass }
          else (a legacy single-use OTP token):
            POST ${ONEZERO_IDENTITY_URL}/getIdToken      { otpSmsToken, email, pass, pinCode: '' }
            POST ${ONEZERO_IDENTITY_URL}/sessions/token  { idToken, pass }
       ⚠️ A successful run is a real login, like one sync.
--otp  1. op read the credentials note, as above (the item's "phone" field, else a prompt).
       2. POST /devices/token + /otp/prepare (CALL_OTP) → a PHONE CALL with a code.
       3. prompt for the code; POST /otp/verify → an OTP token.
       4. POST /getIdToken with it → an idToken.
       5. POST /sessions/token with that idToken, wait ${SECOND_MINT_DELAY_MS / 1000} s, POST it again.
       Nothing is saved anywhere.
Both modes first read the OneZero app's client certificate file (config/onezero-client.pem,
or YNAB_SYNC_ONEZERO_CLIENT_PEM) and stop, before 1Password, if it cannot be used.
Prints, per call: HTTP status, errorResponse.type and resultData KEY names; per token: JWT
claim NAMES, a code-shaped tokenType and lifetime in days. Never a value.`;

function oneZeroItemName(root: string): string {
  const file = path.join(root, 'config', 'accounts.json');
  // accounts.json is gitignored — a fresh worktree has none; use the provider default then.
  if (!existsSync(file)) return resolveCredentialItemName('oneZero');
  const config = JSON.parse(readFileSync(file, 'utf8')) as {
    mappings?: { provider?: string; itemName?: string }[];
  };
  const mapping = config.mappings?.find((m) => m.provider === 'oneZero');
  if (!mapping) throw new Error(`No oneZero account in ${file}`);
  return resolveCredentialItemName('oneZero', mapping.itemName);
}

async function post(
  pathName: string,
  body: Record<string, string>
): Promise<{ json: unknown; shape: ReturnType<typeof describeOneZeroResponse> }> {
  const res = await oneZeroMtlsFetch(`${ONEZERO_IDENTITY_URL}${pathName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => '<non-JSON body>');
  return { json, shape: describeOneZeroResponse(res.status, json) };
}

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function logToken(label: string, token: string): void {
  console.log(`[probe] ${label}`, JSON.stringify(describeOneZeroToken(token)));
}

/** `/getIdToken` with a single-use OTP token; the idToken, or undefined (already logged). */
async function exchangeForIdToken(
  otpToken: string,
  email: string,
  password: string
): Promise<string | undefined> {
  const idCall = await post('/getIdToken', {
    otpSmsToken: otpToken,
    email,
    pass: password,
    pinCode: '',
  });
  console.log('[probe] /getIdToken   ', JSON.stringify(idCall.shape));
  const idToken = resultField(idCall.json, 'idToken');
  if (!idToken) {
    console.log('[probe] no idToken — stopping before /sessions/token.');
    return undefined;
  }
  registerSecretValues([idToken]);
  logToken('idToken          ', idToken);
  return idToken;
}

/** One `/sessions/token` mint; true when it returned an accessToken. */
async function mintSession(label: string, idToken: string, password: string): Promise<boolean> {
  const call = await post('/sessions/token', { idToken, pass: password });
  console.log(`[probe] /sessions/token ${label}`, JSON.stringify(call.shape));
  const accessToken = resultField(call.json, 'accessToken');
  if (accessToken) registerSecretValues([accessToken]);
  return accessToken !== undefined;
}

async function main(): Promise<void> {
  const mode = process.argv.includes('--otp') ? 'otp' : process.argv.includes('--run') ? 'run' : '';
  if (!mode) {
    console.log(PLAN);
    return;
  }
  const root = path.resolve(import.meta.dirname, '..');
  // The OneZero app's client certificate file (DECISIONS #119), before the 1Password prompt.
  pinOneZeroClientPemPath(root);
  loadOneZeroClientCertForApp();
  const itemName = oneZeroItemName(root);
  const bundle = loadCredentialBundle();
  registerSecretValues(collectSecretValues(bundle));
  const fields = bundle.banks[itemName]?.fields;
  if (!fields) throw new Error(`No "${itemName}" item in the credentials note`);
  const { email, password } = fields;
  if (!email || !password) throw new Error(`"${itemName}" is missing email or password`);
  console.log(`[probe] item "${itemName}" — ${mode} at ${new Date().toISOString()}`);

  if (mode === 'run') {
    const stored = fields['otpLongTermToken'];
    if (!stored) throw new Error(`"${itemName}" has no otpLongTermToken`);
    logToken('stored token     ', stored);
    const idToken = isOneZeroIdToken(stored)
      ? stored
      : await exchangeForIdToken(stored, email, password);
    if (idToken) await mintSession('', idToken, password);
    return;
  }

  // The note may have lost the phone the in-app refresh saved (an earlier `--force` migration did);
  // ask for it then, at a prompt, so it stays out of argv and the shell history.
  const phone =
    fields['phone'] ?? (await prompt('[probe] no "phone" in the note — phone (+972…): '));
  if (!phone.startsWith('+'))
    throw new Error('the phone number must start with + and a country code');
  const { otpContext } = await requestOneZeroOtp({ factorValue: phone });
  registerSecretValues([otpContext]);
  console.log('[probe] /otp/prepare ok — answer the phone call.');
  const otpCode = await prompt('[probe] code: ');
  if (!/^\d{4,8}$/.test(otpCode)) throw new Error('the code must be 4–8 digits');
  const { otpToken } = await verifyOneZeroOtp({ otpContext, otpCode });
  registerSecretValues([otpToken]);
  logToken('OTP token        ', otpToken);

  const idToken = await exchangeForIdToken(otpToken, email, password);
  if (!idToken) return;
  const first = await mintSession('#1', idToken, password);
  await new Promise((resolve) => setTimeout(resolve, SECOND_MINT_DELAY_MS));
  const second = await mintSession('#2', idToken, password);
  console.log(
    `[probe] idToken reusable: ${first && second ? 'YES — two sessions from one idToken' : 'NO'}`
  );
}

main().catch((error: unknown) => {
  console.error(`[probe] failed: ${describeError(error)}`);
  process.exit(1);
});
