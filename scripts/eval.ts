import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'dotenv/config';
import { ALL_PROVIDER_IDS, type LlmProviderId } from '@twiggy/agent';
import { prisma } from '@twiggy/database';
import {
  formatEvalMarkdownReport,
  runLiveEvaluation,
  sanitizeEvalReportForPublication,
} from '../packages/evaluation/src/index.js';

async function main() {
  const limitArg = process.argv.find((a) => a.startsWith('--limit='));
  const idsArg = process.argv.find((a) => a.startsWith('--ids='));
  const delayArg = process.argv.find((a) => a.startsWith('--delay='));
  const providerArg = process.argv.find((a) => a.startsWith('--provider='));
  const modelArg = process.argv.find((a) => a.startsWith('--model='));
  const nowIsoArg = process.argv.find((a) => a.startsWith('--now-iso='));
  const rawNowIso = nowIsoArg?.split('=')[1]?.trim();
  const parsedNow = rawNowIso ? new Date(rawNowIso) : undefined;
  const now =
    parsedNow && !Number.isNaN(parsedNow.getTime()) ? parsedNow : undefined;
  const rawProvider = providerArg?.split('=')[1]?.trim().toLowerCase();
  const providerOverride =
    rawProvider && (ALL_PROVIDER_IDS as readonly string[]).includes(rawProvider)
      ? (rawProvider as LlmProviderId)
      : undefined;
  const modelOverride = modelArg?.split('=')[1]?.trim() || undefined;
  const limit = limitArg ? Number(limitArg.split('=')[1]) : undefined;
  const intentIds = idsArg
    ? idsArg
        .split('=')[1]!
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n))
    : undefined;
  const delayMsBetweenIntents = delayArg ? Number(delayArg.split('=')[1]) : 4000;

  console.log(
    `Running Twiggy Genie live M6 evaluation (${
      providerOverride ? `provider=${providerOverride}${modelOverride ? ` model=${modelOverride}` : ''}, ` : ''
    }${
      intentIds?.length
        ? `intents [${intentIds.join(', ')}]`
        : limit
          ? `first ${limit}`
          : 'all 40'
    })...`,
  );

  const report = await runLiveEvaluation({
    limit: Number.isFinite(limit) ? limit : undefined,
    intentIds,
    delayMsBetweenIntents: Number.isFinite(delayMsBetweenIntents)
      ? delayMsBetweenIntents
      : 4000,
    providerOverride,
    modelOverride,
    now,
    onProgress: (index, total, res) => {
      console.log(
        `[${index}/${total}] Intent #${res.id} (${res.city}, ${res.diet}, via ${res.providerUsed ?? '?'}/${res.modelUsed ?? '?'}) -> ${res.passed ? 'PASS' : 'FAIL'} | tools=${res.metrics.toolCalls} (${res.metrics.toolNames.join(',') || 'none'}) | retries=${res.metrics.retries} | ${res.metrics.latencyMs}ms${res.passed ? '' : ` | category=${res.failureCategory} | reasons=${res.failureReasons.join('; ')}`}`,
      );
    },
  });

  const reportsDir = resolve(process.cwd(), 'reports');
  mkdirSync(reportsDir, { recursive: true });

  const suffix = providerOverride ? `-${providerOverride}` : '';
  const jsonPath = resolve(reportsDir, `m6-evaluation${suffix}.json`);
  const mdPath = resolve(reportsDir, `m6-evaluation${suffix}.md`);
  const compatJsonPath = resolve(reportsDir, 'eval-report.json');
  const compatMdPath = resolve(reportsDir, 'eval-report.md');

  const sanitizedReport = sanitizeEvalReportForPublication(report);
  const jsonStr = JSON.stringify(sanitizedReport, null, 2);
  const mdStr = formatEvalMarkdownReport(sanitizedReport);

  writeFileSync(jsonPath, jsonStr, 'utf-8');
  writeFileSync(mdPath, mdStr, 'utf-8');
  if (!providerOverride) {
    writeFileSync(compatJsonPath, jsonStr, 'utf-8');
    writeFileSync(compatMdPath, mdStr, 'utf-8');
  }

  console.log(
    `Evaluation complete: ${report.passedCount}/${report.evaluatedCount} passed (${report.taskSuccessRate}%).`,
  );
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
