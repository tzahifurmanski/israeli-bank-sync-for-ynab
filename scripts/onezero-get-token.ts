/**
 * Get a OneZero token outside the app: the fallback for its "Refresh token" button.
 *
 * This script:
 * 1. Reads the logins as the app does at start: `config/accounts.json` says where each one is in
 *    1Password (DECISIONS #174), and one `op` call reads them
 * 2. Requests an OTP via the chosen channel (default CALL_OTP: SMS is often
 *    Twilio-blocked and EMAIL_OTP tokens don't work for getIdToken)
 * 3. Prompts you to enter the OTP code
 * 4. Exchanges the single-use OTP token for OneZero's long-lived idToken
 *    (`/getIdToken`, DECISIONS #94), reused by every later login, no more calls
 * 5. Saves that token to the app's own token item (`<item>-tokens`, DECISIONS #162), never to
 *    your OneZero login; the value is never printed and never on argv. If the exchange fails,
 *    the OTP token is saved instead, good for one login, as before #94.
 *
 * Usage: npx tsx scripts/onezero-get-token.ts +972XXXXXXXXX [CALL_OTP|SMS_OTP|EMAIL_OTP] [itemName]
 *
 * Thin CLI wrapper: the identity-API calls live in `src/sync/onezero-otp.ts`
 * (shared with the web app's OTP-refresh routes). Note the module's errors
 * carry only the URL path + status, never the response body (value-free by
 * construction).
 */
import path from 'node:path';
import { createInterface } from 'readline';
import {
  getOneZeroIdToken,
  requestOneZeroOtp,
  verifyOneZeroOtp,
  type OneZeroOtpChannel,
} from '../src/sync/onezero-otp.js';
import { loadConfiguredCredentials, pickLogin } from '../src/credentials/credential-load.js';
import { collectSecretValues } from '../src/credentials/credential-store.js';
import { withOneZeroToken, writeTokenItem } from '../src/credentials/op-token-item.js';
import { describeError, registerSecretValues } from '../src/sync/redact.js';
import {
  loadOneZeroClientCertForApp,
  pinOneZeroClientPemPath,
} from '../src/sync/onezero-client-pem.js';

const USAGE =
  'Usage: npx tsx scripts/onezero-get-token.ts +972XXXXXXXXX [CALL_OTP|SMS_OTP|EMAIL_OTP] [itemName]';

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  const phoneNumber = process.argv[2];
  if (!phoneNumber?.startsWith('+')) {
    console.error(USAGE);
    console.error('Phone number must start with + and include country code');
    process.exit(1);
  }
  const channel = (process.argv[3] ?? 'CALL_OTP').toUpperCase();
  if (!['CALL_OTP', 'SMS_OTP', 'EMAIL_OTP'].includes(channel)) {
    console.error('Channel must be CALL_OTP (default), SMS_OTP, or EMAIL_OTP');
    process.exit(1);
  }

  // The OneZero app's client certificate file (DECISIONS #119), before 1Password and the call:
  // a missing or broken file stops here with a message naming the path.
  const root = path.resolve(import.meta.dirname, '..');
  pinOneZeroClientPemPath(root);
  loadOneZeroClientCertForApp();

  console.log('Reading credentials from 1Password...');
  const { bundle, tokens } = await loadConfiguredCredentials(path.join(root, 'config'));
  registerSecretValues(collectSecretValues(bundle));
  const { itemName, fields } = pickLogin(bundle, 'oneZero', process.argv[4]);
  const { email = '', password = '' } = fields; // the loader refuses an empty one
  console.log(`  Login: ${itemName}`);

  // Steps 1+2: device token + OTP request (one call into the shared module).
  // Default CALL_OTP — the reliable one: SMS is often Twilio-blocked and
  // EMAIL_OTP tokens don't work for getIdToken. EMAIL_OTP uses the email as
  // factorValue; the other channels use the phone.
  const factorValue = channel === 'EMAIL_OTP' ? email : phoneNumber;
  console.log(`\nRequesting OTP via ${channel}...`);
  const { otpContext } = await requestOneZeroOtp({
    factorValue,
    channel: channel as OneZeroOtpChannel,
  });
  console.log('  OTP requested — answer the phone call (CALL_OTP) or check SMS/email.');

  // Step 3: Prompt for OTP code
  const otpCode = await prompt('\nEnter the OTP code: ');
  if (!otpCode) {
    console.error('No code entered, aborting.');
    process.exit(1);
  }

  // Step 4: Verify OTP and get long-term token
  console.log('\nVerifying OTP code...');
  const { otpToken } = await verifyOneZeroOtp({ otpContext, otpCode });
  registerSecretValues([otpToken]);

  // Step 5: the long-lived idToken (errors are value-free: path + status only)
  let token = otpToken;
  try {
    ({ idToken: token } = await getOneZeroIdToken({ otpToken, email, password }));
    console.log('  Got the long-lived idToken — later logins need no code.');
  } catch (err) {
    console.error(
      `  Could not get the long-lived idToken (${describeError(err)}); ` +
        'saving the one-login OTP token instead.'
    );
  }

  registerSecretValues([token]);

  console.log('\nSaving the token to 1Password (the value is never printed)...');
  writeTokenItem(withOneZeroToken(tokens, itemName, { otpLongTermToken: token }));
  console.log(
    `\n=== SUCCESS === Saved the OneZero token of "${itemName}" to the app's token item.`
  );
  console.log('Restart the app: it reads 1Password only when it starts.');
}

main().catch((err) => {
  console.error('Error:', describeError(err));
  process.exit(1);
});
