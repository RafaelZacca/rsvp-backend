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
    exitCodes: [] as number[],
    logs: [] as string[],
    errors: [] as string[],
    timers: [] as { fn: () => void; ms: number; unref: boolean }[],
  };
  const deps = {
    exit: (code: number) => {
      calls.exits.push(code);
    },
    setExitCode: (code: number) => {
      calls.exitCodes.push(code);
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

// A stack trace in a log line: a newline followed by an indented "at ...".
const STACK = /\n\s+at /;

// Fail fast instead of hanging if a shutdown never finishes.
describe('lifecycle shutdown', { timeout: 5000 }, () => {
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
    assert.match(calls.errors[0], STACK);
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

  test('a reason that is an object is logged with its contents', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);

    await lifecycle.onFatal('Unhandled promise rejection', { code: 'E_HASURA', detail: { n: 1 } });

    assert.deepEqual(calls.errors, [
      "Unhandled promise rejection, shutting down: { code: 'E_HASURA', detail: { n: 1 } }",
    ]);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a startup failure that is not an Error is still one readable line', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);

    await lifecycle.onStartupFailure({ reason: 'bad config' });

    assert.deepEqual(calls.errors, ["Startup failed: { reason: 'bad config' }"]);
    assert.deepEqual(calls.exits, [1]);
  });

  test('a non-Error startup failure with a long array stays on one line', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    const list = Array.from({ length: 30 }, (_, i) => i + 1);

    await lifecycle.onStartupFailure({ reason: 'bad config', nested: { list, port: 4000 } });

    assert.equal(calls.errors.length, 1);
    assert.equal(calls.errors[0].split('\n').length, 1);
    assert.match(calls.errors[0], /^Startup failed: \{ reason: 'bad config', nested: \{ list: \[/);
    assert.match(calls.errors[0], /\b30 \], port: 4000 \} \}$/);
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
    assert.match(calls.errors[0], STACK);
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

  test('the exit code is recorded before waiting for the stopper', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    lifecycle.setStopper(countingStopper(() => new Promise<void>(() => {})));

    void lifecycle.onFatal('Uncaught exception', new Error('boom'));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(calls.exitCodes, [1]);
    assert.deepEqual(calls.exits, []);
  });

  test('a signal records exit code 0 before waiting for the stopper', async () => {
    const { deps, calls } = fakeDeps();
    const lifecycle = createLifecycle(deps);
    lifecycle.setStopper(countingStopper(() => new Promise<void>(() => {})));

    void lifecycle.onSignal('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(calls.exitCodes, [0]);
    assert.deepEqual(calls.exits, []);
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
    assert.deepEqual(calls.exitCodes, [0, 1]);
    finishStop();
    await stopping;

    assert.equal(stopper.calls, 1);
    assert.deepEqual(calls.exits, [1]);
  });
});

describe('installProcessHandlers', { timeout: 5000 }, () => {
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

// runChild kills a child that is still running after CHILD_KILL_MS. Each test's limit is longer,
// so a child that never exits fails its test's assertions instead of timing the test out.
const CHILD_KILL_MS = 10000;
const CHILD_TEST_TIMEOUT_MS = CHILD_KILL_MS + 5000;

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
    const guard = setTimeout(() => child.kill('SIGKILL'), CHILD_KILL_MS);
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

// Each test starts a ts-node child, which takes about 1 s, or 2-4 s with
// --experimental-test-coverage. The tests run one after another, so each test has its own limit
// (CHILD_TEST_TIMEOUT_MS) and the suite has none.
describe('lifecycle in a real process', () => {
  test('SIGTERM during a busy boot exits 0', { timeout: CHILD_TEST_TIMEOUT_MS }, async () => {
    const result = await runChild('busy-boot', 'SIGTERM');

    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.match(result.out, /SIGTERM received, shutting down/);
  });

  test('SIGINT during a busy boot exits 0', { timeout: CHILD_TEST_TIMEOUT_MS }, async () => {
    const result = await runChild('busy-boot', 'SIGINT');

    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.match(result.out, /SIGINT received, shutting down/);
  });

  test(
    'an unhandled rejection is logged, shuts down and exits 1 without a crash dump',
    { timeout: CHILD_TEST_TIMEOUT_MS },
    async () => {
      const result = await runChild('reject');

      assert.equal(result.code, 1);
      assert.match(result.err, /Unhandled promise rejection, shutting down: Error: boom/);
      assert.match(result.err, STACK);
      assert.doesNotMatch(result.err, /Node\.js v/);
      assert.match(result.out, /stopper ran/);
    }
  );

  test(
    'an uncaught exception is logged, shuts down and exits 1 without a crash dump',
    { timeout: CHILD_TEST_TIMEOUT_MS },
    async () => {
      const result = await runChild('throw');

      assert.equal(result.code, 1);
      assert.match(result.err, /Uncaught exception, shutting down: Error: boom/);
      assert.match(result.err, STACK);
      assert.doesNotMatch(result.err, /Node\.js v/);
      assert.match(result.out, /stopper ran/);
    }
  );

  test(
    'a fatal error still exits 1 when the process ends before the stopper settles',
    { timeout: CHILD_TEST_TIMEOUT_MS },
    async () => {
      const result = await runChild('stuck-stop');

      assert.equal(result.code, 1);
      assert.match(result.err, /Uncaught exception, shutting down: Error: boom/);
    }
  );
});
