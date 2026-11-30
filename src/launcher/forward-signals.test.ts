import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { forwardSignalsAndExit } from './forward-signals.js';

/**
 * The launcher's last step: Ctrl-C (or a SIGTERM) on the launcher reaches `next start`, and the
 * launcher exits only when the server has, with the server's code. Fakes for both processes;
 * `src/ci/launcher-signals.test.ts` runs the same function in real processes.
 */

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  readonly kills: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

class FakeLauncher extends EventEmitter {
  readonly exit = jest.fn<(code: number) => void>();
}

let child: FakeChild;
let launcher: FakeLauncher;
let consoleError: jest.SpiedFunction<typeof console.error>;

beforeEach(() => {
  child = new FakeChild();
  launcher = new FakeLauncher();
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  forwardSignalsAndExit(child, 3141, launcher);
});

afterEach(() => {
  consoleError.mockRestore();
});

describe('forwardSignalsAndExit', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('passes a %s on the launcher to the server', (signal) => {
    launcher.emit(signal);

    expect(child.kills).toEqual([signal]);
  });

  it('does not exit on the signal itself, only when the server has exited', () => {
    launcher.emit('SIGTERM');
    expect(launcher.exit).not.toHaveBeenCalled();

    child.emit('exit', 0, null);

    expect(launcher.exit).toHaveBeenCalledWith(0);
  });

  it('passes every repeat of a signal on, so a second Ctrl-C reaches the server too', () => {
    launcher.emit('SIGINT');
    launcher.emit('SIGINT');

    expect(child.kills).toEqual(['SIGINT', 'SIGINT']);
  });

  it('exits with the server code and prints nothing when the server stopped cleanly', () => {
    child.emit('exit', 0, null);

    expect(launcher.exit).toHaveBeenCalledWith(0);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('exits 1 and stays silent when the server was ended by a forwarded signal', () => {
    child.emit('exit', null, 'SIGTERM');

    expect(launcher.exit).toHaveBeenCalledWith(1);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('exits with the server code and explains it when the server failed', () => {
    child.emit('exit', 1, null);

    expect(launcher.exit).toHaveBeenCalledWith(1);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('lsof -ti :3141'));
  });

  it('exits 1 and names the signal when something else killed the server', () => {
    child.emit('exit', null, 'SIGKILL');

    expect(launcher.exit).toHaveBeenCalledWith(1);
    expect(consoleError).toHaveBeenCalledWith('[app] next start was killed by SIGKILL.');
  });

  it('exits 0 when the server reports neither a code nor a signal', () => {
    child.emit('exit', null, null);

    expect(launcher.exit).toHaveBeenCalledWith(0);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'stays silent, and exits with the same code, when the server answers a forwarded %s with exit code %i',
    (signal, code) => {
      launcher.emit(signal);
      child.emit('exit', code, null);

      // Silent: the "port in use" explanation of a 130/143 is wrong after a Ctrl-C. Not 0: a
      // Ctrl-C stops `npm run app && next-thing` instead of running the next thing.
      expect(launcher.exit).toHaveBeenCalledWith(code);
      expect(consoleError).not.toHaveBeenCalled();
    }
  );

  it('still explains a 130 nobody asked for (no signal was forwarded)', () => {
    child.emit('exit', 130, null);

    expect(launcher.exit).toHaveBeenCalledWith(130);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('[app] next start exited'));
  });

  it('still explains a code that does not answer the forwarded signal', () => {
    launcher.emit('SIGINT');
    child.emit('exit', 143, null);

    expect(launcher.exit).toHaveBeenCalledWith(143);
  });

  it('says why, and exits 1, when the server could not be started at all', () => {
    child.pid = undefined; // what a ChildProcess has when its spawn failed
    child.emit('error', Object.assign(new Error('spawn next ENOENT'), { code: 'ENOENT' }));

    expect(consoleError).toHaveBeenCalledWith(
      '[app] could not start next start: spawn next ENOENT'
    );
    expect(launcher.exit).toHaveBeenCalledWith(1);
  });

  it('reports an error from a server that is running, and still exits only when it has', () => {
    child.emit('error', new Error('kill EPERM')); // a signal it could not be sent

    expect(consoleError).toHaveBeenCalledWith('[app] next start: kill EPERM');
    expect(launcher.exit).not.toHaveBeenCalled();
    child.emit('exit', 0, null);
    expect(launcher.exit).toHaveBeenCalledWith(0);
  });

  it('tags its message with the launcher that runs it', () => {
    const demoChild = new FakeChild();
    const demoLauncher = new FakeLauncher();
    forwardSignalsAndExit(demoChild, 3151, demoLauncher, '[demo]');
    demoChild.emit('exit', 1, null);

    expect(consoleError).toHaveBeenCalledWith(expect.stringMatching(/^\[demo\] next start exited/));
  });

  it("listens on the launcher's own process when given none", () => {
    const on = jest.spyOn(process, 'on').mockImplementation(() => process);
    try {
      forwardSignalsAndExit(new FakeChild(), 3141);

      expect(on.mock.calls.map(([event]) => event)).toEqual(['SIGINT', 'SIGTERM']);
    } finally {
      on.mockRestore();
    }
  });
});
