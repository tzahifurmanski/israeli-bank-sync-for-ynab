import { afterEach, expect, it, vi } from 'vitest';
import { __resetSetupChromeForTests, CHROME_OK_FOR_MS, launchChromeForSetup } from './setup-chrome';

afterEach(() => {
  __resetSetupChromeForTests();
  vi.useRealTimers();
});

it('starts one Chrome for requests that overlap', async () => {
  let finish = (): void => undefined;
  const launch = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const both = [launchChromeForSetup(launch), launchChromeForSetup(launch)];
  await vi.waitFor(() => expect(launch).toHaveBeenCalled());
  finish();
  await Promise.all(both);
  expect(launch).toHaveBeenCalledTimes(1);
});

it('counts a Chrome that started as working for a minute, then starts it again', async () => {
  vi.useFakeTimers();
  const launch = vi.fn(async () => undefined);
  await launchChromeForSetup(launch);
  vi.setSystemTime(Date.now() + CHROME_OK_FOR_MS - 1);
  await launchChromeForSetup(launch);
  expect(launch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 1);
  await launchChromeForSetup(launch);
  expect(launch).toHaveBeenCalledTimes(2);
});

it('gives a failure to everyone who waits and never keeps it, so a repaired Chrome shows at once', async () => {
  const launch = vi.fn(async () => undefined);
  launch.mockRejectedValueOnce(new Error('did not start'));
  const both = await Promise.allSettled([
    launchChromeForSetup(launch),
    launchChromeForSetup(launch),
  ]);
  expect(both.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  await expect(launchChromeForSetup(launch)).resolves.toBeUndefined();
  expect(launch).toHaveBeenCalledTimes(2);
});
