import { performance } from 'node:perf_hooks';
import {
  buildSkillCompoundBatch,
  compileSkillMetadata,
  deleteSkillSync,
  ensureHandsRegistryReady,
  getSkillFastPathMetrics,
  listSkillsSync,
  resetSkillFastPathMetrics,
  routeIntent,
  upsertSkillSync,
} from '../server-hands-engine.ts';
import { checkMediaBinaries } from '../server-media-engine.ts';

async function runHttpBench(
  name: string,
  url: string,
  opts: RequestInit,
  runs: number
): Promise<{ name: string; runs: number; avgMs: number; minMs: number; maxMs: number; p95Ms: number; ok: number }> {
  const times: number[] = [];
  let ok = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const res = await fetch(url, opts);
    await res.text();
    const elapsed = performance.now() - t0;
    times.push(elapsed);
    if (res.ok) ok += 1;
  }
  times.sort((a, b) => a - b);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
  return {
    name,
    runs,
    avgMs: Number(avg.toFixed(2)),
    minMs: Number(times[0].toFixed(2)),
    maxMs: Number(times[times.length - 1].toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    ok,
  };
}

async function main() {
  const phase = process.argv[2] || 'snapshot';
  console.log(`\n=== JARVIS PERFORMANCE BENCHMARK (${phase.toUpperCase()}) ===`);

  // 1. Seed 50 temporary benchmark skills into SQLite
  await ensureHandsRegistryReady();
  const benchOwner = 'fb:bench_perf_owner';
  const benchIds: string[] = [];
  for (let i = 0; i < 50; i++) {
    const id = `bench-skill-${String(i).padStart(2, '0')}`;
    benchIds.push(id);
    const { skill } = compileSkillMetadata({
      id,
      name: `Bench Workflow ${i}`,
      description: `Automated repeatable desktop routine number ${i}`,
      triggers: [
        `run bench routine ${i}`,
        `open bench app ${i} for {{topic}}`,
        `launch dashboard panel ${i}`,
      ],
      aliases: [`bench ${i}`, `quick panel ${i}`],
      steps: [
        { mode: 'system', action: 'open_application', app: 'notepad', targetLabel: 'Open Notepad' },
        { mode: 'system', action: 'write_text', text: `Routine ${i} {{topic}}`, targetLabel: 'Write Note' },
      ],
      source: 'recorded',
    });
    upsertSkillSync(skill, false, benchOwner);
  }

  try {
    // Warm one lookup
    routeIntent('run bench routine 25', undefined, { ownerId: benchOwner });
    resetSkillFastPathMetrics();

    // Measure 200 mixed routeIntent() calls across 50+ skills
    const queries = [
      'run bench routine 25',
      'open bench app 12 for quarterly metrics',
      'launch dashboard panel forty two',
      'totally unrelated random desktop query xyz999',
    ];
    const rStart = performance.now();
    for (let i = 0; i < 200; i++) {
      routeIntent(queries[i % queries.length], undefined, { ownerId: benchOwner });
    }
    const routeTotalMs = performance.now() - rStart;
    const routeAvgMs = routeTotalMs / 200;

    // Measure 50 Stage 3 parameterized skill -> validated compound batch builds (local Node CPU time only; NOT Windows app execution time)
    const fpBatchTimes: number[] = [];
    const fpValTimes: number[] = [];
    let fpOk = 0;
    const caps = { system: true, browser: false, uia: false, vision: true };
    for (let i = 0; i < 50; i++) {
      const r = routeIntent(`open bench app ${i % 50} for quarterly metrics`, undefined, { ownerId: benchOwner });
      if (r.skill) {
        const b = buildSkillCompoundBatch(r.skill, r.extractedVariables, caps);
        fpBatchTimes.push(b.batchBuildMs);
        fpValTimes.push(b.validationMs);
        if (b.ok) fpOk += 1;
      }
    }
    const fpMetrics = getSkillFastPathMetrics();
    const avgOf = (arr: number[]) =>
      arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3)) : 0;

    // Measure 50 listSkillsSync() calls
    const lStart = performance.now();
    let skillCount = 0;
    for (let i = 0; i < 50; i++) {
      skillCount = listSkillsSync(undefined, benchOwner).length;
    }
    const listTotalMs = performance.now() - lStart;
    const listAvgMs = listTotalMs / 50;

    console.log(
      JSON.stringify({
        metric: 'skill_routing',
        skillsInDb: skillCount,
        route200TotalMs: Number(routeTotalMs.toFixed(2)),
        routeAvgMs: Number(routeAvgMs.toFixed(3)),
        list50TotalMs: Number(listTotalMs.toFixed(2)),
        listAvgMs: Number(listAvgMs.toFixed(3)),
      })
    );
    console.log(
      JSON.stringify({
        metric: 'stage3_fast_path_local_only',
        note: 'Local Node.js CPU time only; excludes Windows bridge/UIA/application execution time',
        batchBuildRuns: fpBatchTimes.length,
        batchBuildOk: fpOk,
        avgParamValidationMs: avgOf(fpValTimes),
        avgBatchBuildMs: avgOf(fpBatchTimes),
        avgMatcherLatencyMs: fpMetrics.avgMatcherLatencyMs,
        avgSkillLookupMs: fpMetrics.avgSkillLookupMs,
        avgParamExtractMs: fpMetrics.avgParamExtractMs,
        fastPathMatches: fpMetrics.fastPathMatches,
        fallbackRate: fpMetrics.fallbackRate,
        aiCallsPerFastPathTask: 0,
      })
    );
  } finally {
    for (const id of benchIds) deleteSkillSync(id, benchOwner);
  }

  // 2. Measure checkMediaBinaries() x5 consecutive calls
  const bStart = performance.now();
  let ffmpegOk = false;
  for (let i = 0; i < 5; i++) {
    const res = await checkMediaBinaries();
    ffmpegOk = res.ffmpegAvailable && res.ffprobeAvailable;
  }
  const binsTotalMs = performance.now() - bStart;
  console.log(
    JSON.stringify({
      metric: 'media_binaries_probe_x5',
      ffmpegAndFfprobeAvailable: ffmpegOk,
      totalMs: Number(binsTotalMs.toFixed(2)),
      avgMs: Number((binsTotalMs / 5).toFixed(2)),
    })
  );

  // 3. Measure live HTTP endpoints against port 3000
  const base = 'http://127.0.0.1:3000';
  const jsonHeaders = {
    'Content-Type': 'application/json',
  };
  const httpResults = [
    await runHttpBench('GET /api/health', `${base}/api/health`, {}, 15),
    await runHttpBench('GET /api/media/capabilities', `${base}/api/media/capabilities`, {}, 6),
    await runHttpBench('GET /api/jarvis/hands/skills', `${base}/api/jarvis/hands/skills`, {}, 15),
    await runHttpBench(
      'POST /api/jarvis/hands/hybrid-plan (fast_path)',
      `${base}/api/jarvis/hands/hybrid-plan`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ goal: 'open notepad' }),
      },
      15
    ),
    await runHttpBench(
      'POST /api/jarvis/chat (local_instant)',
      `${base}/api/jarvis/chat`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ message: 'what is the time' }),
      },
      15
    ),
  ];
  for (const r of httpResults) {
    console.log(JSON.stringify({ metric: 'http', ...r }));
  }

  try {
    const perfRes = await fetch(`${base}/api/performance/metrics`);
    if (perfRes.ok) {
      const perf = (await perfRes.json()) as Record<string, unknown>;
      console.log(JSON.stringify({ metric: 'server_telemetry', memory: perf.memory, caches: perf.caches }));
    }
  } catch {
    // older server without endpoint during before run
  }

  // 4. Memory snapshot
  const mem = process.memoryUsage();
  console.log(
    JSON.stringify({
      metric: 'bench_process_memory',
      heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
      rssMB: Number((mem.rss / 1024 / 1024).toFixed(2)),
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
