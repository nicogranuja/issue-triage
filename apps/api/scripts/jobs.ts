/**
 * `npm run jobs -- retry --kind triage|write-back [--since <iso>] [--dry-run]`: puts failed jobs
 * back in the queue once the cause is fixed. See `retryFailedJobs` and the README's runbook.
 *
 * With PGlite, stop the API first: the embedded database must only be open in one process.
 */
import { createLogger } from '../src/logging.js';
import { ConfigError, loadDatabaseConfig } from '../src/config.js';
import { connectDatabase } from '../src/db/client.js';
import { describeRetry, parseJobsArgs, retryFailedJobs } from '../src/triage/retry.js';

const logger = createLogger({ name: 'jobs' });

let options;
try {
  options = parseJobsArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

try {
  const database = await connectDatabase(loadDatabaseConfig());
  try {
    console.log(describeRetry(await retryFailedJobs(database.db, options)));
  } finally {
    await database.close();
  }
} catch (error) {
  if (error instanceof ConfigError) {
    logger.fatal(error.message);
  } else {
    // Through the safe serializer: a query error would otherwise print its parameters.
    logger.fatal({ err: error }, 'retrying jobs failed');
  }
  process.exitCode = 1;
}
