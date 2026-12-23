import { startService } from '@farmx/common/server';

import { createServiceOptions } from './app.js';

try {
  const options = createServiceOptions();
  const app = await startService(options);
  const { config } = options.container.cradle;
  // The event consumer and the BullMQ jobs run only in the real process.
  if (config.JOBS_ENABLED) await app.diContainer.resolve('jobsRuntime').start();
  if (config.EVENTS_ENABLED) app.diContainer.resolve('eventsRuntime').start();
} catch (error) {
  // Logger may not exist yet (e.g. invalid config), so write to stderr.
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
}
