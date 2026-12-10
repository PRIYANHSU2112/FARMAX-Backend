import { startService } from '@farmx/common/server';

import { createServiceOptions } from './app.js';

try {
  const options = createServiceOptions();
  const app = await startService(options);
  const { config } = options.container.cradle;
  // Background work runs only in the real process (tests never touch AMQP or OpenSearch loops).
  if (config.EVENTS_ENABLED) app.diContainer.resolve('eventsRuntime').start();
  // Every replica bootstraps / refreshes the index state; worker replicas also index.
  app.diContainer.resolve('indexWorker').start(config.WORKER_ENABLED);
  app.diContainer.resolve('queryLog').start(config.WORKER_ENABLED);
  app.diContainer.resolve('assistantService').start(config.WORKER_ENABLED);
} catch (error) {
  // Logger may not exist yet (e.g. invalid config), so write straight to stderr.
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}
`);
  process.exit(1);
}
