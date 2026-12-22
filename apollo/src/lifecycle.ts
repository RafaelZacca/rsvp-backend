// Process lifecycle: one shutdown path for stop signals, unexpected errors and startup failures.
// index.ts loads this module before the app, so it must not import anything (no dependencies).

export const SHUTDOWN_TIMEOUT_MS = 5000;

export type Stopper = () => Promise<void>;

type Deps = {
  exit: (code: number) => void;
  log: (message: string) => void;
  error: (message: string) => void;
  setTimer: (fn: () => void, ms: number) => { unref(): unknown };
};

const defaultDeps: Deps = {
  exit: (code) => process.exit(code),
  log: (message) => console.log(message),
  error: (message) => console.error(message),
  setTimer: (fn, ms) => setTimeout(fn, ms),
};

const formatError = (err: unknown): string =>
  err instanceof Error ? (err.stack ?? err.message) : String(err);

export function createLifecycle(deps: Deps = defaultDeps) {
  let stopper: Stopper | undefined;
  let shuttingDown = false;
  let exitCode = 0;

  const shutdown = async (code: number) => {
    // An error while already shutting down is not lost: it turns the exit code into 1.
    exitCode = Math.max(exitCode, code);
    if (shuttingDown) return;
    shuttingDown = true;
    // Not listening yet: there are no requests to finish.
    if (!stopper) return deps.exit(exitCode);

    // Safety net: never hang past the container stop grace period.
    deps
      .setTimer(() => {
        deps.error(`Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms, forcing exit`);
        deps.exit(1);
      }, SHUTDOWN_TIMEOUT_MS)
      .unref();

    try {
      await stopper();
      deps.exit(exitCode);
    } catch (err) {
      deps.error(`Error during shutdown: ${formatError(err)}`);
      deps.exit(1);
    }
  };

  return {
    // Called once the HTTP server is listening: how to stop it gracefully.
    setStopper: (fn: Stopper) => {
      stopper = fn;
    },
    onSignal: (signal: NodeJS.Signals) => {
      // A second signal does not start a second shutdown.
      if (shuttingDown) return;
      deps.log(`${signal} received, shutting down`);
      return shutdown(0);
    },
    onFatal: (kind: string, err: unknown) => {
      deps.error(`${kind}, shutting down: ${formatError(err)}`);
      return shutdown(1);
    },
    onStartupFailure: (err: unknown) => {
      // One clear line: the message names the cause (port, config value, module).
      deps.error(`Startup failed: ${err instanceof Error ? err.message : String(err)}`);
      return shutdown(1);
    },
  };
}

export type Lifecycle = ReturnType<typeof createLifecycle>;

// Registers the stop signals and the last-resort error handlers on the process.
export function installProcessHandlers(lifecycle: Lifecycle, proc: NodeJS.EventEmitter = process) {
  proc.on('SIGTERM', lifecycle.onSignal);
  proc.on('SIGINT', lifecycle.onSignal);
  proc.on('unhandledRejection', (reason) =>
    lifecycle.onFatal('Unhandled promise rejection', reason)
  );
  proc.on('uncaughtException', (err) => lifecycle.onFatal('Uncaught exception', err));
}
