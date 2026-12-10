import { startService } from '@farmx/common/server';

import { createServiceOptions } from './app.js';

try {
  const options = createServiceOptions();
  const app = await startService(options);
  const { config } = options.container.cradle;
  // Outbox relay, payment-event consumer and BullMQ jobs run only in the real process (tests call
  // the services directly).
  if (config.EVENTS_ENABLED) app.diContainer.resolve('eventsRuntime').start();
  if (config.JOBS_ENABLED) await app.diContainer.resolve('jobsRuntime').start();
} catch (error) {
  // Logger may not exist yet (e.g. invalid config such as ADS_SERVE_KEYS), so write to stderr.
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}
`);
  process.exit(1);
}
