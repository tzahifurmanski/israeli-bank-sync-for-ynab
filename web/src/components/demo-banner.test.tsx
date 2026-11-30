// @vitest-environment jsdom
/**
 * The demo banner (DECISIONS #129) renders from server state at request time: present only
 * while the demo switch is on, absent in a normal run, and it asks for per-request rendering
 * (`connection()`), so no build can carry it baked in or out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const connection = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('next/server', () => ({ connection }));

import { DemoBanner } from './demo-banner';

afterEach(() => {
  vi.unstubAllEnvs();
  connection.mockClear();
});

describe('DemoBanner', () => {
  it('shows the demo notice in demo mode', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    render((await DemoBanner()) ?? <></>);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Demo data — nothing here is real, nothing is sent anywhere'
    );
    expect(connection).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '0', 'true'])('renders nothing when the switch is %s', async (value) => {
    if (value !== undefined) vi.stubEnv('YNAB_SYNC_DEMO', value);
    expect(await DemoBanner()).toBeNull();
    expect(connection).toHaveBeenCalledTimes(1);
  });
});
