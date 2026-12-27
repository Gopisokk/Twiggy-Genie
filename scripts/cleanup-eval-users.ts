import 'dotenv/config';
import { cleanupExpiredEvalUsers } from '@twiggy/commerce';
import { prisma } from '@twiggy/database';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const hoursArg = process.argv.find((a) => a.startsWith('--older-than-hours='));
  const parsedHours = hoursArg ? Number(hoursArg.split('=')[1]) : undefined;
  const olderThanHours =
    parsedHours !== undefined && Number.isFinite(parsedHours) && parsedHours >= 0
      ? parsedHours
      : undefined;

  const result = await cleanupExpiredEvalUsers({ olderThanHours, dryRun });
  console.log(
    result.dryRun
      ? `Dry run: ${result.matchedCount} expired evaluation user(s) eligible for deletion (cutoff: ${result.cutoffIso}).`
      : `Deleted ${result.deletedCount} expired evaluation user(s) (cutoff: ${result.cutoffIso}).`,
  );
}

main()
  .catch((err) => {
    console.error('Eval user cleanup failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
