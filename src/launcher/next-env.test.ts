import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { NEXT_TELEMETRY_ENV, withNextTelemetryOff } from './next-env.js';

describe('withNextTelemetryOff', () => {
  it('sets the variable to 1, overriding a parent value, and keeps the rest', () => {
    const parent = { PATH: '/bin', [NEXT_TELEMETRY_ENV]: '0' };
    expect(withNextTelemetryOff(parent)).toEqual({ PATH: '/bin', [NEXT_TELEMETRY_ENV]: '1' });
    expect(parent[NEXT_TELEMETRY_ENV]).toBe('0');
  });
});

describe('scripts/app.ts', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'scripts', 'app.ts'), 'utf8');

  it('builds and starts Next with telemetry off', () => {
    const uses = source.match(/env: withNextTelemetryOff\(process\.env\)/g) ?? [];
    expect(uses).toHaveLength(2);
  });
});
