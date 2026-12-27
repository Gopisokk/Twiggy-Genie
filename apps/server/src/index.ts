import 'dotenv/config';
import {
  startEvalUserCleanupScheduler,
  startOrderLifecycleSimulator,
} from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import { buildServer } from './app.js';

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const host = process.env.HOST ?? '0.0.0.0';

  const app = await buildServer();
  const stopSimulator = startOrderLifecycleSimulator();
  const stopEvalCleanup = startEvalUserCleanupScheduler();

  const shutdown = async () => {
    stopEvalCleanup();
    stopSimulator();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port, host });
  app.log.info(`Twiggy Genie server listening on http://${host}:${port} (MCP at /mcp)`);
}

main().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
