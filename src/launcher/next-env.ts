/**
 * The environment every launcher gives `next build` and `next start`: Next.js's anonymous
 * telemetry is off, so a user's own bank-sync checkout never phones home (DECISIONS #138). One
 * place for the variable, shared by `scripts/app.ts` and the demo plan (`./demo-plan.ts`).
 */
export const NEXT_TELEMETRY_ENV = 'NEXT_TELEMETRY_DISABLED';

/** `env` with Next's telemetry switched off; the input is never changed. */
export function withNextTelemetryOff(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> {
  return { ...env, [NEXT_TELEMETRY_ENV]: '1' };
}
