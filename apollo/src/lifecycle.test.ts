import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import {
  createLifecycle,
  installProcessHandlers,
  Lifecycle,
  SHUTDOWN_TIMEOUT_MS,
} from './lifecycle';

function fakeDeps() {
  const calls = {
    exits: [] as number[],
    logs: [] as string[],
    errors: [] as string[],
    timers: [] as { fn: () => void; ms: number; unref: boolean }[],
  };
  const deps = {
    exit: (code: number) => {
      calls.exits.push(code);
    },
    log: (message: string) => {
      calls.logs.push(message);
    },
    error: (message: string) => {
      calls.errors.push(message);
    },
    setTimer: (fn: () => void, ms: number) => {
      const timer = { fn, ms, unref: false };
      calls.timers.push(timer);
      return {
        unref: () => {
          timer.unref = true;
        },
      };
    },
  };
  return { deps, calls };
}

function countingStopper(result: () => Promise<void> = async () => {}) {
  const stopper = async () => {
    stopper.calls++;
    return result();
  };
  stopper.calls = 0;
  return stopper;
}

describe('lifecycle shutdown', () => {
  test('a signal before the server is listening exits 0 at once', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);

    await lifecycle.onSignal('SIGTERM');

    assert.deepEqual(calls.logs, ['SIGTERM received, shutting down']);
    assert.deepEqual(calls.exits, [0]);
    assert.equal(calls.timers.length, 0);
  });

  test('a signal once listening runs the stopper, then exits 0', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    const stopper = countingStopper();
    lifecycle.setStopper(stopper);

    await lifecycle.onSignal('SIGINT');

    assert.deepEqual(calls.logs, ['SIGINT received, shutting down']);
    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [0]);
    assert.deepEqual(calls.errors, []);
  });

  test('a second signal during shutdown does not start a second shutdown', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    const stopper = countingStopper();
    lifecycle.setStopper(stopper);

    const first = lifecycle.onSignal('SIGTERM');
    const second = lifecycle.onSignal('SIGINT');
    await Promise.all([first, second]);

    assert.deepEqual(calls.logs, ['SIGTERM received, shutting down']);
    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [0]);
  });

  test('an unhandled rejection is logged with its message, shuts down and exits 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    const stopper = countingStopper();
    lifecycle.setStopper(stopper);

    await lifecycle.onFatal('Unhandled promise rejection', new Error('boom'));

    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /^Unhandled promise rejection, shutting down: Error: boom/);
    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a reason that is not an Error is logged as text', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);

    await lifecycle.onFatal('Unhandled promise rejection', 'text');

    assert.deepEqual(calls.errors, ['Unhandled promise rejection, shutting down: text']);
    assert.deepEqual(calls.exits, [1]);
  });

  test('an uncaught exception is logged, shuts down and exits 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    const stopper = countingStopper();
    lifecycle.setStopper(stopper);

    await lifecycle.onFatal('Uncaught exception', new Error('kaboom'));

    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /^Uncaught exception, shutting down: Error: kaboom/);
    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a stopper that fails is logged and exits 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    lifecycle.setStopper(
      countingStopper(async () => {
        throw new Error('close failed');
      })
    );

    await lifecycle.onSignal('SIGTERM');

    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /^Error during shutdown: Error: close failed/);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a stopper that never finishes is cut off by the safety timer with exit 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    lifecycle.setStopper(countingStopper(() => new Promise<void>(() => {})));

    void lifecycle.onSignal('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(calls.timers.length, 1);
    assert.equal(calls.timers[0].ms, SHUTDOWN_TIMEOUT_MS);
    assert.equal(calls.timers[0].unref, true);
    assert.deepEqual(calls.exits, []);

    calls.timers[0].fn();

    assert.deepEqual(calls.errors, [
      `Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms, forcing exit`,
    ]);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a startup failure logs one line without a stack and exits 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);

    await lifecycle.onStartupFailure(
      new Error('listen EADDRINUSE: address already in use :::4000')
    );

    assert.deepEqual(calls.errors, [
      'Startup failed: listen EADDRINUSE: address already in use :::4000',
    ]);
    assert.doesNotMatch(calls.errors[0], /\n\s+at /);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a fatal error during a signal shutdown turns the exit code into 1', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    let finishStop = () => {};
    const stopper = countingStopper(() => new Promise<void>((resolve) => (finishStop = resolve)));
    lifecycle.setStopper(stopper);

    const stopping = lifecycle.onSignal('SIGTERM');
    await lifecycle.onFatal('Uncaught exception', new Error('during stop'));
    finishStop();
    await stopping;

    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [1]);
  });
});

describe('installProcessHandlers', () => {
  function recordingLifecycle() {
    const seen: string[] = [];
    const lifecycle: Lifecycle = {
      setStopper: () => {},
      onSignal: async (signal) => {
        seen.push(`signal ${signal}`);
      },
      onFatal: async (kind, err) => {
        seen.push(`${kind}: ${(err as Error).message}`);
      },
      onStartupFailure: async () => {},
    };
    const proc = new EventEmitter();
    installProcessHandlers(lifecycle, proc);
    return { proc, seen };
  }

  test('SIGTERM reaches the lifecycle', () => {
    const { proc, seen } = recordingLifecycle();
    proc.emit('SIGTERM', 'SIGTERM');
    assert.deepEqual(seen, ['signal SIGTERM']);
  });

  test('SIGINT reaches the lifecycle', () => {
    const { proc, seen } = recordingLifecycle();
    proc.emit('SIGINT', 'SIGINT');
    assert.deepEqual(seen, ['signal SIGINT']);
  });

  test('unhandledRejection reaches the lifecycle as a fatal error', () => {
    const { proc, seen } = recordingLifecycle();
    proc.emit('unhandledRejection', new Error('rejected'), Promise.resolve());
    assert.deepEqual(seen, ['Unhandled promise rejection: rejected']);
  });

  test('uncaughtException reaches the lifecycle as a fatal error', () => {
    const { proc, seen } = recordingLifecycle();
    proc.emit('uncaughtException', new Error('thrown'));
    assert.deepEqual(seen, ['Uncaught exception: thrown']);
  });
});

type ChildResult = { code: number | null; signal: NodeJS.Signals | null; out: string; err: string };

// Runs src/test/lifecycleChild.ts in a real process. With `signal`, it is sent 100 ms after the
// child reports `ready`, which lands inside the child's 500 ms busy boot.
function runChild(scenario: string, signal?: NodeJS.Signals): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--require',
      'ts-node/register',
      path.join(__dirname, 'test', 'lifecycleChild.ts'),
      scenario,
    ]);
    const guard = setTimeout(() => child.kill('SIGKILL'), 15000);
    let out = '';
    let err = '';
    let signalled = false;
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (signal && !signalled && out.includes('ready\n')) {
        signalled = true;
        setTimeout(() => child.kill(signal), 100);
      }
    });
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code, exitSignal) => {
      clearTimeout(guard);
      resolve({ code, signal: exitSignal, out, err });
    });
  });
}

describe('lifecycle in a real process', () => {
  test('SIGTERM during a busy boot exits 0', async () => {
    const result = await runChild('busy-boot', 'SIGTERM');

    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.match(result.out, /SIGTERM received, shutting down/);
  });

  test('SIGINT during a busy boot exits 0', async () => {
    const result = await runChild('busy-boot', 'SIGINT');

    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.match(result.out, /SIGINT received, shutting down/);
  });

  test('an unhandled rejection is logged, shuts down and exits 1 without a crash dump', async () => {
    const result = await runChild('reject');

    assert.equal(result.code, 1);
    assert.match(result.err, /Unhandled promise rejection, shutting down: Error: boom/);
    assert.doesNotMatch(result.err, /Node\.js v/);
    assert.match(result.out, /stopper ran/);
  });

  test('an uncaught exception is logged, shuts down and exits 1 without a crash dump', async () => {
    const result = await runChild('throw');

    assert.equal(result.code, 1);
    assert.match(result.err, /Uncaught exception, shutting down: Error: boom/);
    assert.doesNotMatch(result.err, /Node\.js v/);
    assert.match(result.out, /stopper ran/);
  });
});
