import { describe, it } from '@paulmillr/jsbt/test.js';
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as sp from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const harness = fileURLToPath(new URL('./bench.mjs', import.meta.url));
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

async function withDirectory(run) {
  const directory = await mkdtemp(sp.join(tmpdir(), 'chokidar-comparison-test-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function watcherModule(marker, action = "queueMicrotask(() => watcher.emit('ready'));") {
  return `import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
export function watch(root, options) {
  appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, options }) + '\\n');
  const watcher = new EventEmitter();
  watcher.close = async () => {};
  ${action}
  return watcher;
}`;
}

async function compare(directory, extraEnv = {}) {
  const summary = sp.join(directory, 'summary.txt');
  const { stdout } = await execute(
    process.execPath,
    [
      harness,
      '--compare',
      sp.join(directory, 'base.mjs'),
      base,
      sp.join(directory, 'head.mjs'),
      head,
      '20',
    ],
    {
      timeout: 15_000,
      env: {
        ...process.env,
        CHOKIDAR_BENCH_TMPDIR: directory,
        GITHUB_STEP_SUMMARY: summary,
        ...extraEnv,
      },
    }
  );
  return { report: JSON.parse(stdout), summary: await readFile(summary, 'utf8') };
}

describe('revision scan comparison', () => {
  it('loads both revisions with one harness and fresh children', async () => {
    await withDirectory(async (directory) => {
      for (const side of ['base', 'head']) {
        await writeFile(
          sp.join(directory, `${side}.mjs`),
          watcherModule(sp.join(directory, `${side}.jsonl`))
        );
      }
      const { report, summary } = await compare(directory);
      equal(report.base, base);
      equal(report.head, head);
      equal(report.comparisons.length, 3);
      equal(report.unavailable, undefined);
      deepEqual(report.config, {
        fileCount: 20,
        filesPerDir: 100,
        leafDirs: 1,
        shape: 'balanced',
        scenario: 'baseline',
      });
      const pids = new Set();
      for (const side of ['base', 'head']) {
        const rows = (await readFile(sp.join(directory, `${side}.jsonl`), 'utf8'))
          .trim()
          .split('\n')
          .map(JSON.parse);
        equal(rows.length, 3);
        for (const row of rows) pids.add(row.pid);
        deepEqual(
          rows.map((row) => row.options),
          [
            { backend: 'native', atomic: false },
            { backend: 'native-recursive', atomic: false },
            { backend: 'polling', atomic: false, pollingInterval: 25 },
          ]
        );
      }
      equal(pids.size, 6);
      for (const row of report.comparisons) {
        equal(row.unavailable, undefined);
        ok(row.readyMs.base >= 0);
        ok(row.peakRssBytes.head > 0);
      }
      match(summary, /report only/);
      match(summary, /startup and module loading/);
      equal(
        (await readdir(directory)).some((name) => name.startsWith('chokidar-compare-')),
        false
      );
    });
  });

  it('reports equal values, decreases, and large regressions without a threshold', async () => {
    const { compareMeasurements, formatComparison } = await import('./bench.mjs');
    const expected = {
      base: { revision: base, mode: 'polling' },
      head: { revision: head, mode: 'polling' },
    };
    const left = { ...expected.base, readyMs: 10, peakRssBytes: 100 };
    const right = { ...expected.head, readyMs: 10, peakRssBytes: 100 };
    equal(compareMeasurements(left, right, expected).readyMs.percent, 0);
    right.readyMs = 5;
    equal(compareMeasurements(left, right, expected).readyMs.percent, -50);
    right.readyMs = 1000;
    const large = compareMeasurements(left, right, expected);
    equal(large.readyMs.percent, 9900);
    equal(large.unavailable, undefined);
    match(formatComparison({ comparisons: [{ mode: 'polling', ...large }] }), /\+9900.00%/);
    left.readyMs = 0;
    const zero = compareMeasurements(left, right, expected);
    equal(zero.readyMs.percent, null);
    match(formatComparison({ comparisons: [{ mode: 'polling', ...zero }] }), /N\/A \(zero base\)/);
  });

  it('rejects missing, invalid, mismatched, and incomplete measurements', async () => {
    const { compareMeasurements } = await import('./bench.mjs');
    const metadata = {
      revision: base,
      mode: 'polling',
      node: process.version,
      platform: process.platform,
      config: { fileCount: 20 },
      definition: 'peak-through-ready',
    };
    const expected = { base: metadata, head: { ...metadata, revision: head } };
    const left = { ...expected.base, readyMs: 1, peakRssBytes: 1024 };
    const right = { ...expected.head, readyMs: 2, peakRssBytes: 2048 };
    for (const invalid of [
      null,
      {},
      { error: 'timeout' },
      { ...right, readyMs: NaN },
      { ...right, readyMs: Infinity },
      { ...right, readyMs: -1 },
      { ...right, peakRssBytes: 0 },
      { ...right, peakRssBytes: undefined },
    ]) {
      ok(compareMeasurements(left, invalid, expected).unavailable);
    }
    for (const key of Object.keys(metadata)) {
      ok(compareMeasurements(left, { ...right, [key]: 'mismatch' }, expected).unavailable);
      ok(compareMeasurements({ ...left, [key]: 'mismatch' }, right, expected).unavailable);
    }
  });

  it('surfaces failed preparation and imports without manufacturing measurements', async () => {
    await withDirectory(async (directory) => {
      const missing = await compare(directory);
      ok(missing.report.comparisons.every((row) => row.unavailable));
      match(missing.summary, /Unavailable/);
      const unprepared = await compare(directory, { CHOKIDAR_BENCH_PREPARED: 'false' });
      ok(unprepared.report.unavailable);
      deepEqual(unprepared.report.results, []);
      match(unprepared.summary, /Comparison unavailable/);
    });
  });

  it('kills stalled children and removes incomplete result files', async () => {
    const { measure } = await import('./bench.mjs');
    await withDirectory(async (directory) => {
      const entry = sp.join(directory, 'stall.mjs');
      const marker = sp.join(directory, 'pid.jsonl');
      await writeFile(entry, watcherModule(marker, 'setInterval(() => {}, 1000);'));
      const resultFile = sp.join(directory, 'result.json');
      const result = await measure(
        entry,
        directory,
        { mode: 'polling', config: {} },
        resultFile,
        1000
      );
      ok(result.error);
      equal((await readdir(directory)).includes('result.json'), false);
      const { pid } = JSON.parse((await readFile(marker, 'utf8')).trim());
      let running = false;
      try {
        process.kill(pid, 0);
        running = true;
      } catch {}
      equal(running, false);
    });
  });

  it('samples high-water RSS in the ready callback, not after close', async () => {
    const { measure } = await import('./bench.mjs');
    await withDirectory(async (directory) => {
      const entry = sp.join(directory, 'peak.mjs');
      await writeFile(
        entry,
        watcherModule(
          sp.join(directory, 'pid.jsonl'),
          `
        let peak = 2048;
        process.resourceUsage = () => ({ maxRSS: peak });
        queueMicrotask(() => { watcher.emit('ready'); peak = 4096; });
        watcher.close = async () => { peak = 8192; };
      `
        )
      );
      const result = await measure(
        entry,
        directory,
        { mode: 'polling', config: {} },
        sp.join(directory, 'result.json')
      );
      equal(result.peakRssBytes, 2048 * 1024);
      equal(result.error, undefined);
    });
  });

  it('runs when invoked through symlinked directories and script paths', async () => {
    await withDirectory(async (directory) => {
      const repo = sp.resolve(sp.dirname(harness), '..');
      const linkedDir = sp.join(directory, 'linked-repo');
      const linkedScript = sp.join(directory, 'linked.mjs');
      await symlink(repo, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        await symlink(harness, linkedScript);
      } catch (error) {
        if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
          return;
        }
        throw error;
      }
      for (const entry of [sp.join(linkedDir, 'benchmark', 'bench.mjs'), linkedScript]) {
        let failure;
        try {
          await execute(process.execPath, [entry, '--child', 'bogus'], { timeout: 15_000 });
        } catch (error) {
          failure = error;
        }
        ok(failure, `${entry} should reject the unknown mode`);
        equal(failure.code, 1);
        match(failure.stderr, /unknown mode: bogus/);
      }
    });
  });
});

await it.run(true);
