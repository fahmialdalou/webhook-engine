import type { Logger } from 'pino';

type Task = { name: string; run: () => Promise<unknown> };

export function registerShutdown(logger: Logger, timeoutMs: number, tasks: Task[]): void {
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutdown started');

    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, 'shutdown timed out, forcing exit');
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    let failed = false;
    for (const task of tasks) {
      try {
        await task.run();
        logger.info({ task: task.name }, 'shutdown step completed');
      } catch (error) {
        failed = true;
        logger.error({ err: error, task: task.name }, 'shutdown step failed');
      }
    }
    logger.info('shutdown finished');
    process.exit(failed ? 1 : 0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
