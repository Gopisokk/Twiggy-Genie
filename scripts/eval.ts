import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'dotenv/config';
import { prisma } from '@twiggy/database';
import {
  formatEvalMarkdownReport,
  runLiveEvaluation,
} from '../packages/evaluation/src/index.js';

async function main() {
  const limitArg = process.argv.find((a) => a.startsWith('--limit='));
  const delayArg = process.argv.find((a) => a.startsWith('--delay='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : undefined;
  const delayMsBetweenIntents = delayArg ? Number(delayArg.split('=')[1]) : 400;

  console.log(
    `Running Twiggy Genie live M6 evaluation (${limit ? `first ${limit}` : 'all 40'} intents)...`,
  );

  const report = await runLiveEvaluation({
    limit: Number.isFinite(limit) ? limit : undefined,
    delayMsBetweenIntents: Number.isFinite(delayMsBetweenIntents)
      ? delayMsBetweenIntents
      : 400,
  });

  const reportsDir = resolve(process.cwd(), 'reports');
  mkdirSync(reportsDir, { recursive: true });

  const jsonPath = resolve(reportsDir, 'eval-report.json');
  const mdPath = resolve(reportsDir, 'eval-report.md');

  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(mdPath, formatEvalMarkdownReport(report), 'utf-8');

  console.log(`Evaluation complete: ${report.passedCount}/${report.evaluatedCount} passed (${report.taskSuccessRate}%).`);
  console.log(`JSON report written to ${jsonPath}`);
  console.log(`Markdown report written to ${mdPath}`);
}

main()
  .catch((err) => {
    console.error('Evaluation failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
