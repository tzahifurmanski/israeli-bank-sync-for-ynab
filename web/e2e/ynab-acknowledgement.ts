/**
 * Acknowledge YNAB's third-party notice (DECISIONS #158) through the app's own route, the way the
 * screen does: GET the notice's hash, POST it back. Used by `globalSetup` once per run and by the
 * notice's own spec to put the acknowledgement back. Throws on any answer but success, so a run
 * never goes on with every page behind the notice.
 */
export async function acknowledgeYnabNotice(baseURL: string): Promise<void> {
  const url = new URL('/api/acknowledgement', baseURL).toString();
  const status = await fetch(url);
  if (!status.ok) throw new Error(`GET /api/acknowledgement answered ${status.status}`);
  const body: unknown = await status.json();
  const textSha256 =
    typeof body === 'object' && body !== null && 'textSha256' in body ? body.textSha256 : undefined;
  if (typeof textSha256 !== 'string') {
    throw new Error('GET /api/acknowledgement gave no textSha256');
  }
  const posted = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ textSha256 }),
  });
  if (!posted.ok) throw new Error(`POST /api/acknowledgement answered ${posted.status}`);
}
