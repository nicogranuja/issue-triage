import { createLogger } from './logging.js';
import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { connectDatabase } from './db/client.js';
import { seedDemoDataIfEmpty } from './dev/seed.js';
import { registerQueueGauges } from './telemetry/metrics.js';
import { isLoopback, startTelemetry } from './telemetry/sdk.js';
import { countQueue } from './triage/queue.js';
import { startTriageWorker } from './triage/start.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });
  // First, so the providers are registered before anything looks up a tracer or a meter.
  const telemetry = startTelemetry({ serviceName: 'issue-triage-api', logger });

  const database = await connectDatabase(config.database, {
    onPoolError: (error) => {
      logger.error({ err: error }, 'idle database connection failed');
    },
  });
  // The embedded database is private to this process, so it migrates itself on startup. A shared
  // Postgres is migrated as a separate deploy step (`npm run db:migrate`).
  if (database.driver === 'pglite') {
    await database.migrate();
  }
  logger.info({ driver: database.driver }, 'database ready');
  registerQueueGauges(() => countQueue(database.db));
  if (config.seedDemoData && (await seedDemoDataIfEmpty(database.db))) {
    logger.info('loaded demo data into the empty database');
  }

  const app = await buildApp({ config, db: database.db, logger });
  app.addHook('onClose', () => database.close());

  // With PGlite the worker must run here: the embedded database belongs to this one process.
  // With Postgres it can run here, in `npm run worker` processes, or both.
  const worker = await startTriageWorker(config, database.db, logger);

  const shutdown = (signal: NodeJS.Signals) => {
    logger.info({ signal }, 'shutting down');
    // The worker goes first: it still needs the database to put interrupted jobs back.
    Promise.resolve(worker?.stop())
      .then(() => app.close())
      // Last, so the final runs' spans and metrics are exported.
      .then(() => telemetry.shutdown())
      .then(
        () => process.exit(0),
        (error: unknown) => {
          logger.error({ err: error }, 'error during shutdown');
          process.exit(1);
        },
      );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await app.listen({ host: config.server.host, port: config.server.port });
  if (config.auth.mode === 'dev') {
    logger.warn(
      isLoopback(config.server.host) ? {} : { host: config.server.host },
      'dev mode: GitHub sign-in is not configured, so the review API serves only requests from this machine, as the "local" reviewer',
    );
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    // Through the safe serializer: a startup query error would otherwise print its parameters.
    createLogger().fatal({ err: error }, 'startup failed');
  }
  process.exit(1);
});
