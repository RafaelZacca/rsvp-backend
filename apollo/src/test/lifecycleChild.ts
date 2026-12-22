// Child process for the process tests in lifecycle.test.ts. argv[2] picks the scenario:
// - busy-boot: synchronous work right after the handlers are installed, standing in for
//   loading the app's dependencies, so the parent can send a signal while it runs.
// - reject: a promise rejection that nothing handles.
// - throw: an exception thrown from a timer callback.
// - stuck-stop: as throw, but the stopper never settles and nothing keeps the process alive,
//   so the event loop empties on its own while shutdown is still waiting.
import { writeSync } from 'fs';
import { createLifecycle, installProcessHandlers } from '../lifecycle';

const scenario = process.argv[2];

const lifecycle = createLifecycle();
installProcessHandlers(lifecycle);
// Synchronous write, so the parent sees it even while this process is busy.
writeSync(1, 'ready\n');

if (scenario === 'busy-boot') {
  const until = Date.now() + 500;
  while (Date.now() < until) {
    // busy wait
  }
}

if (scenario === 'stuck-stop') {
  lifecycle.setStopper(() => new Promise<void>(() => {}));
} else {
  lifecycle.setStopper(async () => {
    writeSync(1, 'stopper ran\n');
  });
  // Keeps the process alive like a listening server would.
  setInterval(() => {}, 1000);
}

if (scenario === 'reject') {
  setTimeout(() => {
    Promise.reject(new Error('boom'));
  }, 50);
}

if (scenario === 'throw' || scenario === 'stuck-stop') {
  setTimeout(() => {
    throw new Error('boom');
  }, 50);
}
