// Entry point. It installs the stop and error handlers before the app and its dependencies
// load, so a stop that arrives during startup still exits cleanly. Keep ./lifecycle the only
// static import here: anything imported above the import() below loads before the handlers.
import { createLifecycle, installProcessHandlers } from './lifecycle';

const lifecycle = createLifecycle();
installProcessHandlers(lifecycle);

import('./server').then(({ start }) => start(lifecycle)).catch(lifecycle.onStartupFailure);
