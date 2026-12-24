import { NextResponse } from 'next/server';
import { isFakeCredentialsMode } from '@/lib/credentials';
import { observeRoute } from '@/lib/observed-route';
import { requireSameOrigin } from '@/lib/origin-guard';
import { getCodeRoot, getProjectRoot } from '@/lib/project-root';
import { launchChromeForSetup } from '@/lib/setup-chrome';
import {
  doctorChecks,
  doctorOnePasswordCheck,
  nodeDoctorDeps,
} from '../../../../../src/launcher/doctor-deps';
import { runDoctor, type NamedResult } from '../../../../../src/launcher/doctor';

export const dynamic = 'force-dynamic';

// The doctor can name vaults, logins, items and fields. Keep those names on the server.
function publicPasswordResult({ name, status }: NamedResult): NamedResult {
  if (status === 'ok') {
    return {
      name,
      status,
      detail: 'The 1Password CLI verified the required items and login fields.',
    };
  }
  return {
    name,
    status,
    detail: 'The 1Password CLI could not verify the required items and login fields.',
    fix: 'check CLI access and the logins in config/accounts.json, then run npm run doctor for details',
  };
}

export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/setup', async () => {
    const deps = nodeDoctorDeps(getCodeRoot(), { dataRoot: getProjectRoot() });
    // A custom header cannot be set by a link, a prefetch or a cross-origin form.
    const clicked = request.headers.get('X-Check-1Password') === '1';
    const skipOp = !clicked || isFakeCredentialsMode();
    const checks = clicked
      ? [doctorOnePasswordCheck(deps, skipOp)]
      : doctorChecks(
          { ...deps, launchChrome: () => launchChromeForSetup(() => deps.launchChrome()) },
          { skipOp: true }
        );
    const { results } = await runDoctor(checks, () => undefined);
    return NextResponse.json(
      { results: skipOp ? results : results.map(publicPasswordResult) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  });
}
