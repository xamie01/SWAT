import cluster from 'node:cluster';
import os from 'node:os';

const parsed = Number(process.env.API_WORKERS ?? Math.min(4, Math.max(2, os.availableParallelism())));
const workerCount = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;

if (cluster.isPrimary && workerCount > 1) {
  const rateLimitRedisUrl = process.env.RATE_LIMIT_REDIS_URL || process.env.REDIS_URL;
  if (!rateLimitRedisUrl) {
    console.error('[api-cluster] RATE_LIMIT_REDIS_URL or REDIS_URL is required when API_WORKERS > 1');
    process.exit(1);
  }
  try {
    const { Redis } = await import('ioredis');
    const probe = new Redis(rateLimitRedisUrl, { maxRetriesPerRequest: 1, connectTimeout: 3000, lazyConnect: true });
    await probe.connect();
    await probe.ping();
    await probe.quit();
  } catch (error) {
    console.error(
      `[api-cluster] Failed to reach rate-limit Redis before spawning ${workerCount} workers: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    process.exit(1);
  }
  process.env.RATE_LIMIT_USE_REDIS = 'true';

  let shuttingDown = false;
  for (let i = 0; i < workerCount; i += 1) {
    cluster.fork();
  }
  cluster.on('exit', (worker, code, signal) => {
    if (!shuttingDown) {
      console.error(`[api-cluster] worker ${worker.process.pid} exited (code=${code}, signal=${signal}); restarting`);
      cluster.fork();
    }
  });
  const shutdown = (sig: NodeJS.Signals) => {
    shuttingDown = true;
    const active = Object.values(cluster.workers ?? {}).filter((w): w is NonNullable<typeof w> => Boolean(w));
    if (active.length === 0) {
      process.exit(0);
      return;
    }
    let remaining = active.length;
    for (const worker of active) {
      worker.once('exit', () => {
        remaining -= 1;
        if (remaining <= 0) {
          process.exit(0);
        }
      });
      worker.process.kill(sig);
    }
    setTimeout(() => {
      for (const worker of active) {
        try {
          worker.process.kill('SIGKILL');
        } catch {
          // Worker already exited.
        }
      }
      process.exit(0);
    }, 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} else {
  await import('./index.js');
}
