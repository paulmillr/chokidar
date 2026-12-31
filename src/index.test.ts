import { afterEach, beforeEach, describe, it } from '@paulmillr/jsbt/test.js';
import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { exec as cexec } from 'node:child_process';
import { mkdtempSync, watch as nativeWatch, rmSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir as mkd,
  readFile as read,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile as write,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import * as sp from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { promisify } from 'node:util';
import { registerArchitectureTests } from './architecture.test.ts';
import type { EmitArgs, FSWatcherEventMap } from './index.ts';

import * as chokidar from './index.ts';
import { EVENTS as EV, isIBMi, isMacos, isWindows } from './runtime.ts';
import { inspectWatcher as internals, nativeReportsWatchedDirRemoval } from './testing.ts';
import { registerV6Tests, type TestHarness } from './v6.test.ts';

type SpyFn<TArgs extends any[] = any[], TReturn = any> = ((...args: TArgs) => TReturn) & {
  readonly called: boolean;
  readonly callCount: number;
  calls: TArgs[];
  reset: () => void;
};

type Spy<TArgs extends any[] = any[], TReturn = any> = SpyFn<TArgs, TReturn>;

function createSpy<TArgs extends any[] = any[], TReturn = any>(
  implementation?: (...args: TArgs) => TReturn
): Spy<TArgs, TReturn> {
  const calls: TArgs[] = [];
  const wrapped = function (this: unknown, ...args: TArgs): TReturn {
    calls.push(args);
    return implementation ? implementation.apply(this, args) : (undefined as TReturn);
  } as Spy<TArgs, TReturn>;

  wrapped.calls = calls;
  wrapped.reset = () => {
    calls.length = 0;
  };
  Object.defineProperties(wrapped, {
    called: { enumerable: true, get: () => calls.length > 0 },
    callCount: { enumerable: true, get: () => calls.length },
  });
  return wrapped;
}

const TEST_TIMEOUT = 32000; // ms
const imetaurl = import.meta.url;
const FIXTURES_PATH = sp.join(tmpdir(), 'chokidar-' + time());
const WATCHERS: chokidar.FSWatcher[] = [];
let testId = 0;
let currentDir: string;
let USE_SLOW_DELAY: number | undefined;

function detectRecursiveWatch(): boolean {
  if (isIBMi) return false;
  const root = mkdtempSync(sp.join(tmpdir(), 'chokidar-recursive-probe-'));
  try {
    const watcher = nativeWatch(root, { recursive: true });
    watcher.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
      return false;
    }
    throw error;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const canUseRecursiveWatch = detectRecursiveWatch();

function time() {
  return Date.now().toString();
}
const exec = promisify(cexec);
function rmr(dir: string) {
  return rm(dir, { recursive: true, force: true });
}
function mkdir(dir: string, opts = {}) {
  const mode = 0o755; // read + execute
  return mkd(dir, { mode: mode, ...opts });
}
function calledWith<TArgs extends unknown[], TReturn>(
  spy: Spy<TArgs, TReturn>,
  args: TArgs,
  strict?: boolean
): boolean {
  return getCallsWith(spy, args, strict).length > 0;
}
function getCallsWith<TArgs extends unknown[], TReturn>(
  spy: Spy<TArgs, TReturn>,
  args: TArgs,
  strict?: boolean
): TArgs[] {
  return spy.calls.filter(
    (call) => (!strict || args.length === call.length) && args.every((arg, i) => call[i] === arg)
  );
}
function alwaysCalledWith<TArgs extends unknown[], TReturn>(
  spy: Spy<TArgs, TReturn>,
  args: TArgs,
  strict?: boolean
): boolean {
  return spy.calls.every(
    (call) => (!strict || args.length === call.length) && args.every((arg, i) => call[i] === arg)
  );
}

// spyOnReady
function aspy(
  watcher: chokidar.FSWatcher,
  eventName: string,
  spy: SpyFn | null = null,
  noStat: boolean = false
): Promise<Spy> {
  if (typeof eventName !== 'string') {
    throw new TypeError('aspy: eventName must be a String');
  }
  if (spy == null) spy = createSpy();
  return new Promise((resolve, reject) => {
    const handler = noStat
      ? eventName === EV.ALL
        ? (event: string, path: string) => spy(event, path)
        : (path: string) => spy(path)
      : spy;
    const timeout = setTimeout(() => {
      reject(new Error('timeout'));
    }, TEST_TIMEOUT);
    watcher.on(EV.ERROR, (...args) => {
      clearTimeout(timeout);
      reject(...args);
    });
    watcher.on(EV.READY, () => {
      clearTimeout(timeout);
      resolve(spy);
    });
    watcher.on(eventName as keyof FSWatcherEventMap, handler as never);
  });
}

function waitForWatcher(watcher: chokidar.FSWatcher) {
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('timeout'));
    }, TEST_TIMEOUT);
    watcher.on(EV.ERROR, (...args) => {
      clearTimeout(timeout);
      reject(...args);
    });
    watcher.on(EV.READY, (...args) => {
      clearTimeout(timeout);
      resolve(...args);
    });
  });
}

async function delay(delayTime?: number) {
  return new Promise<void>((resolve) => {
    const timer = delayTime || USE_SLOW_DELAY || 20;
    setTimeout(resolve, timer);
  });
}

function listenSocket(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(path, () => resolve(server));
  });
}

// dir path
function dpath(subPath: string) {
  const subd = (testId && testId.toString()) || '';
  return sp.join(FIXTURES_PATH, subd, subPath);
}
function normalizeTestPath(path: string) {
  return sp.normalize(path).replace(/\\/g, '/');
}
// glob path
function gpath(subPath: string) {
  const subd = (testId && testId.toString()) || '';
  return normalizeTestPath(sp.join(FIXTURES_PATH, subd, subPath));
}
currentDir = dpath('');

function cwatch(
  path: Parameters<typeof chokidar.watch>[0] = currentDir,
  opts?: chokidar.ChokidarOptions
) {
  const wt = chokidar.watch(path, opts);
  WATCHERS.push(wt);
  return wt;
}

function isSpyReady(spy: Spy | [spy: Spy, callCount: number, args?: unknown[]]): boolean {
  if (Array.isArray(spy)) {
    const [spyFn, callCount, args] = spy;

    if (args) {
      return getCallsWith(spyFn, args).length >= callCount;
    }

    return spyFn.callCount >= callCount;
  }
  return spy.callCount >= 1;
}

function waitFor(spies: Array<Spy | [spy: Spy, callCount: number, args?: unknown[]]>) {
  if (spies.length === 0) throw new Error('need at least 1 spy');
  // if (spies.length > 1) throw new Error('need 1 spy');
  return new Promise<void>((resolve, reject) => {
    let checkTimer: ReturnType<typeof setTimeout> = setInterval(() => {
      if (!spies.every(isSpyReady)) return;
      clearInterval(checkTimer);
      clearTimeout(timeout);
      resolve();
    }, 20);
    const timeout = setTimeout(() => {
      clearInterval(checkTimer);
      reject(new Error('timeout waitFor, passed ms: ' + TEST_TIMEOUT));
    }, TEST_TIMEOUT);
  });
}

function waitForEvents(watcher: chokidar.FSWatcher, count: number) {
  return new Promise<string[]>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('timeout waitForEvents, passed ms: ' + TEST_TIMEOUT));
    }, TEST_TIMEOUT);
    const events: string[] = [];
    const handler = (event: string, path: string) => {
      events.push(`[ALL] ${event}: ${path}`);

      if (events.length === count) {
        watcher.off('all', handler);
        clearTimeout(timeout);
        resolve(events);
      }
    };

    watcher.on('all', handler);
  });
}

function runTests(baseopts: chokidar.ChokidarOptions) {
  let macosFswatch = isMacos && !baseopts.usePolling;
  let options: chokidar.ChokidarOptions;
  baseopts.persistent = true;

  beforeEach(function clean() {
    USE_SLOW_DELAY = macosFswatch ? 100 : undefined;
    options = {};
    Object.keys(baseopts).forEach((key) => {
      (options as Record<PropertyKey, unknown>)[key] =
        baseopts[key as keyof chokidar.ChokidarOptions];
    });
  });

  describe('watch a directory', () => {
    let readySpy: SpyFn<[], void>;
    let rawSpy: SpyFn<FSWatcherEventMap['raw'], void>;
    let watcher: chokidar.FSWatcher;
    let watcher2: chokidar.FSWatcher;
    beforeEach(async () => {
      options.ignoreInitial = true;
      options.alwaysStat = true;
      readySpy = createSpy<[], void>(function readySpy() {});
      rawSpy = createSpy<FSWatcherEventMap['raw'], void>(function rawSpy() {});
      watcher = cwatch(currentDir, options).on(EV.READY, readySpy).on(EV.RAW, rawSpy);
      await waitForWatcher(watcher);
      if (macosFswatch) await delay();
    });
    afterEach(async () => {
      await waitFor([readySpy]);
      await watcher.close();
      equal(readySpy.callCount, 1);
    });
    it('should produce an instance of chokidar.FSWatcher', () => {
      ok(watcher instanceof chokidar.FSWatcher);
    });
    it('should expose public API methods', () => {
      ok(typeof watcher.on === 'function');
      ok(typeof watcher.emit === 'function');
      ok(typeof watcher.add === 'function');
      ok(typeof watcher.close === 'function');
      ok(typeof watcher.getWatched === 'function');
    });
    it('should emit `add` event when file was added', async () => {
      const testPath = dpath('add.txt');
      const spy = createSpy<EmitArgs, void>(function addSpy() {});
      watcher.on(EV.ADD, spy);
      await delay();
      await write(testPath, time());
      await waitFor([spy]);
      equal(spy.callCount, 1);
      ok(calledWith(spy, [testPath]));
      ok(spy.calls[0][1]); // stats
      ok(rawSpy.called);
    });
    it('should emit nine `add` events when nine files were added in one directory', async () => {
      const paths: string[] = [];
      for (let i = 1; i <= 9; i++) {
        paths.push(dpath(`add${i}.txt`));
      }

      const spy = createSpy();
      watcher.on(EV.ADD, (path) => {
        spy(path);
      });

      await write(paths[0], time());
      await write(paths[1], time());
      await write(paths[2], time());
      await write(paths[3], time());
      await write(paths[4], time());
      await delay(100);

      await write(paths[5], time());
      await write(paths[6], time());

      await delay(150);
      await write(paths[7], time());
      await write(paths[8], time());

      await waitFor([[spy, 4]]);

      await delay(1000);
      await waitFor([[spy, 9]]);
      paths.forEach((path) => {
        ok(calledWith(spy, [path]));
      });
    });
    it('should emit thirtythree `add` events when thirtythree files were added in nine directories', async () => {
      await watcher.close();

      const test1Path = dpath('add1.txt');
      const testb1Path = dpath('b/add1.txt');
      const testc1Path = dpath('c/add1.txt');
      const testd1Path = dpath('d/add1.txt');
      const teste1Path = dpath('e/add1.txt');
      const testf1Path = dpath('f/add1.txt');
      const testg1Path = dpath('g/add1.txt');
      const testh1Path = dpath('h/add1.txt');
      const testi1Path = dpath('i/add1.txt');
      const test2Path = dpath('add2.txt');
      const testb2Path = dpath('b/add2.txt');
      const testc2Path = dpath('c/add2.txt');
      const test3Path = dpath('add3.txt');
      const testb3Path = dpath('b/add3.txt');
      const testc3Path = dpath('c/add3.txt');
      const test4Path = dpath('add4.txt');
      const testb4Path = dpath('b/add4.txt');
      const testc4Path = dpath('c/add4.txt');
      const test5Path = dpath('add5.txt');
      const testb5Path = dpath('b/add5.txt');
      const testc5Path = dpath('c/add5.txt');
      const test6Path = dpath('add6.txt');
      const testb6Path = dpath('b/add6.txt');
      const testc6Path = dpath('c/add6.txt');
      const test7Path = dpath('add7.txt');
      const testb7Path = dpath('b/add7.txt');
      const testc7Path = dpath('c/add7.txt');
      const test8Path = dpath('add8.txt');
      const testb8Path = dpath('b/add8.txt');
      const testc8Path = dpath('c/add8.txt');
      const test9Path = dpath('add9.txt');
      const testb9Path = dpath('b/add9.txt');
      const testc9Path = dpath('c/add9.txt');
      await mkdir(dpath('b'));
      await mkdir(dpath('c'));
      await mkdir(dpath('d'));
      await mkdir(dpath('e'));
      await mkdir(dpath('f'));
      await mkdir(dpath('g'));
      await mkdir(dpath('h'));
      await mkdir(dpath('i'));

      await delay();

      readySpy.reset();
      watcher2 = cwatch(currentDir, options).on(EV.READY, readySpy).on(EV.RAW, rawSpy);
      const spy = await aspy(watcher2, EV.ADD, null, true);

      const filesToWrite = [
        test1Path,
        test2Path,
        test3Path,
        test4Path,
        test5Path,
        test6Path,
        test7Path,
        test8Path,
        test9Path,
        testb1Path,
        testb2Path,
        testb3Path,
        testb4Path,
        testb5Path,
        testb6Path,
        testb7Path,
        testb8Path,
        testb9Path,
        testc1Path,
        testc2Path,
        testc3Path,
        testc4Path,
        testc5Path,
        testc6Path,
        testc7Path,
        testc8Path,
        testc9Path,
        testd1Path,
        teste1Path,
        testf1Path,
        testg1Path,
        testh1Path,
        testi1Path,
      ];

      let currentCallCount = 0;

      for (const fileToWrite of filesToWrite) {
        await write(fileToWrite, time());
        await waitFor([[spy, ++currentCallCount]]);
      }

      ok(calledWith(spy, [test1Path]));
      ok(calledWith(spy, [test2Path]));
      ok(calledWith(spy, [test3Path]));
      ok(calledWith(spy, [test4Path]));
      ok(calledWith(spy, [test5Path]));
      ok(calledWith(spy, [test6Path]));
      ok(calledWith(spy, [test7Path]));
      ok(calledWith(spy, [test8Path]));
      ok(calledWith(spy, [test9Path]));
      ok(calledWith(spy, [testb1Path]));
      ok(calledWith(spy, [testb2Path]));
      ok(calledWith(spy, [testb3Path]));
      ok(calledWith(spy, [testb4Path]));
      ok(calledWith(spy, [testb5Path]));
      ok(calledWith(spy, [testb6Path]));
      ok(calledWith(spy, [testb7Path]));
      ok(calledWith(spy, [testb8Path]));
      ok(calledWith(spy, [testb9Path]));
      ok(calledWith(spy, [testc1Path]));
      ok(calledWith(spy, [testc2Path]));
      ok(calledWith(spy, [testc3Path]));
      ok(calledWith(spy, [testc4Path]));
      ok(calledWith(spy, [testc5Path]));
      ok(calledWith(spy, [testc6Path]));
      ok(calledWith(spy, [testc7Path]));
      ok(calledWith(spy, [testc8Path]));
      ok(calledWith(spy, [testc9Path]));
      ok(calledWith(spy, [testd1Path]));
      ok(calledWith(spy, [teste1Path]));
      ok(calledWith(spy, [testf1Path]));
      ok(calledWith(spy, [testg1Path]));
      ok(calledWith(spy, [testh1Path]));
      ok(calledWith(spy, [testi1Path]));
    });
    it('should emit `addDir` event when directory was added', async () => {
      const testDir = dpath('subdir');
      const spy = createSpy<EmitArgs, void>(function addDirSpy() {});
      watcher.on(EV.ADD_DIR, spy);
      equal(spy.called, false);
      await mkdir(testDir);
      await waitFor([spy]);
      equal(spy.callCount, 1);
      ok(calledWith(spy, [testDir]));
      ok(spy.calls[0][1]); // stats
      ok(rawSpy.called);
    });
    it('should emit `change` event when file was changed', async () => {
      const testPath = dpath('change.txt');
      const spy = createSpy<EmitArgs, void>(function changeSpy() {});
      watcher.on(EV.CHANGE, spy);
      equal(spy.called, false);
      await write(testPath, time());
      await waitFor([spy]);
      ok(calledWith(spy, [testPath]));
      ok(spy.calls[0][1]); // stats
      ok(rawSpy.called);
      equal(getCallsWith(spy, [testPath]).length, 1);
    });
    it('should emit every observable change for rapid writes', async () => {
      const testPath = dpath('change.txt');
      const spy = createSpy<EmitArgs, void>(function quickChangeSpy() {});
      watcher.on(EV.CHANGE, spy);

      await write(testPath, time());
      await delay(10);
      await write(testPath, time());

      // Recursive FSEvents may batch both writes into one native notification.
      // Distinct observed notifications are covered by the event-policy unit test.
      const expected = isMacos && baseopts.backend === 'native-recursive' ? 1 : 2;
      await waitFor([[spy, expected, [testPath]]]);
      ok(getCallsWith(spy, [testPath]).length >= expected);
    });
    it('should not emit `change` after `unlink` when changes were throttled', async () => {
      const testPath = dpath('change.txt');
      const changeSpy = createSpy<EmitArgs, void>(function throttledChangeSpy() {});
      const unlinkSpy = createSpy<EmitArgs, void>(function throttledUnlinkSpy() {});
      watcher.on(EV.CHANGE, changeSpy).on(EV.UNLINK, unlinkSpy);

      await write(testPath, time());
      await delay(10);
      await write(testPath, time());
      await delay(10);
      await unlink(testPath);

      await waitFor([[unlinkSpy, 1, [testPath]]]);
      const changeCallsAtUnlink = getCallsWith(changeSpy, [testPath]).length;

      await delay(120);
      equal(getCallsWith(changeSpy, [testPath]).length, changeCallsAtUnlink);
    });
    it('should emit `unlink` event when file was removed', async () => {
      const testPath = dpath('unlink.txt');
      const spy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      watcher.on(EV.UNLINK, spy);
      equal(spy.called, false);
      await unlink(testPath);
      await waitFor([spy]);
      ok(calledWith(spy, [testPath]));
      equal(!spy.calls[0][1], true); // no stats
      ok(rawSpy.called);
      equal(spy.callCount, 1);
    });
    it('should emit `unlinkDir` event when a directory was removed', async () => {
      const testDir = dpath('subdir');
      const spy = createSpy<EmitArgs, void>(function unlinkDirSpy() {});

      await mkdir(testDir);
      await delay(300);
      watcher.on(EV.UNLINK_DIR, spy);

      await rmr(testDir);
      await waitFor([spy]);
      ok(calledWith(spy, [testDir]));
      equal(!spy.calls[0][1], true); // no stats
      ok(rawSpy.called);
      equal(spy.callCount, 1);
    });
    it('should emit two `unlinkDir` event when two nested directories were removed', async () => {
      const testDir = dpath('subdir');
      const testDir2 = dpath('subdir/subdir2');
      const testDir3 = dpath('subdir/subdir2/subdir3');
      const spy = createSpy<EmitArgs, void>(function unlinkDirSpy() {});

      await mkdir(testDir);
      await mkdir(testDir2);
      await mkdir(testDir3);
      await delay(300);

      watcher.on(EV.UNLINK_DIR, spy);

      await rmr(testDir2);
      await waitFor([[spy, 2]]);

      ok(calledWith(spy, [testDir2]));
      ok(calledWith(spy, [testDir3]));
      equal(!spy.calls[0][1], true); // no stats
      ok(rawSpy.called);
      equal(spy.callCount, 2);
    });
    it('should emit `unlink` and `add` events when a file is renamed', async () => {
      const unlinkSpy = createSpy<EmitArgs, void>(function unlink() {});
      const addSpy = createSpy<EmitArgs, void>(function add() {});
      const testPath = dpath('change.txt');
      const newPath = dpath('moved.txt');
      watcher.on(EV.UNLINK, unlinkSpy).on(EV.ADD, addSpy);
      equal(unlinkSpy.called, false);
      equal(addSpy.called, false);

      await delay();
      await rename(testPath, newPath);
      await waitFor([unlinkSpy, addSpy]);
      ok(calledWith(unlinkSpy, [testPath]));
      equal(!unlinkSpy.calls[0][1], true); // no stats
      equal(addSpy.callCount, 1);
      ok(calledWith(addSpy, [newPath]));
      ok(addSpy.calls[0][1]); // stats
      ok(rawSpy.called);
      if (!macosFswatch) equal(unlinkSpy.callCount, 1);
    });
    it('should emit `add`, not `change`, when previously deleted file is re-added', async () => {
      if (isWindows) {
        console.warn('test skipped');
        return true;
      }
      const unlinkSpy = createSpy<EmitArgs, void>(function unlink() {});
      const addSpy = createSpy<EmitArgs, void>(function add() {});
      const changeSpy = createSpy<EmitArgs, void>(function change() {});
      const testPath = dpath('add.txt');
      watcher.on(EV.UNLINK, unlinkSpy).on(EV.ADD, addSpy).on(EV.CHANGE, changeSpy);
      await write(testPath, 'hello');
      await waitFor([[addSpy, 1, [testPath]]]);
      equal(unlinkSpy.called, false);
      equal(calledWith(changeSpy, [testPath]), false);
      await unlink(testPath);
      await waitFor([[unlinkSpy, 1, [testPath]]]);
      ok(calledWith(unlinkSpy, [testPath]));

      await delay(100);
      await write(testPath, time());
      await waitFor([[addSpy, 2, [testPath]]]);
      ok(calledWith(addSpy, [testPath]));
      equal(calledWith(changeSpy, [testPath]), false);
      equal(addSpy.callCount, 2);
    });
    it('should not emit `unlink` for previously moved files', async () => {
      const unlinkSpy = createSpy<EmitArgs, void>(function unlink() {});
      const testPath = dpath('change.txt');
      const newPath1 = dpath('moved.txt');
      const newPath2 = dpath('moved-again.txt');
      watcher.on(EV.UNLINK, unlinkSpy);
      await rename(testPath, newPath1);

      await delay(300);
      await rename(newPath1, newPath2);
      await waitFor([[unlinkSpy, 1, [newPath1]]]);
      equal(getCallsWith(unlinkSpy, [testPath]).length, 1);
      equal(getCallsWith(unlinkSpy, [newPath1]).length, 1);
      equal(getCallsWith(unlinkSpy, [newPath2]).length, 0);
    });
    it('should survive ENOENT for missing subdirectories', async () => {
      const testDir = dpath('notadir');
      watcher.add(testDir);
    });
    it('should notice when a file appears in a new directory', async () => {
      const testDir = dpath('subdir');
      const testPath = dpath('subdir/add.txt');
      const spy = createSpy<EmitArgs, void>(function addSpy() {});
      watcher.on(EV.ADD, spy);
      equal(spy.called, false);
      await mkdir(testDir);
      await write(testPath, time());
      await waitFor([spy]);
      equal(spy.callCount, 1);
      ok(calledWith(spy, [testPath]));
      ok(spy.calls[0][1]); // stats
      ok(rawSpy.called);
    });
    it('should watch removed and re-added directories', async () => {
      const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const parentPath = dpath('subdir2');
      const subPath = dpath('subdir2/subsub');
      watcher.on(EV.UNLINK_DIR, unlinkSpy).on(EV.ADD_DIR, addSpy);
      await mkdir(parentPath);

      await waitFor([[addSpy, 1, [parentPath]]]);
      await rmr(parentPath);
      await waitFor([[unlinkSpy, 1, [parentPath]]]);
      ok(calledWith(unlinkSpy, [parentPath]));
      await mkdir(parentPath);

      await waitFor([[addSpy, 2]]);
      await mkdir(subPath);
      await waitFor([[addSpy, 3]]);
      ok(calledWith(addSpy, [parentPath]));
      ok(calledWith(addSpy, [subPath]));
    });
    it('should emit `unlinkDir` and `add` when dir is replaced by file', async () => {
      options.ignoreInitial = true;
      const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const testPath = dpath('dirFile');
      await mkdir(testPath);
      await delay(300);
      watcher.on(EV.UNLINK_DIR, unlinkSpy).on(EV.ADD, addSpy);

      await rmr(testPath);
      await waitFor([unlinkSpy]);

      await write(testPath, 'file content');
      await waitFor([addSpy]);

      ok(calledWith(unlinkSpy, [testPath]));
      ok(calledWith(addSpy, [testPath]));
    });
    it('should emit `unlink` and `addDir` when file is replaced by dir', async () => {
      options.ignoreInitial = true;
      const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const testPath = dpath('fileDir');
      await write(testPath, 'file content');
      watcher.on(EV.UNLINK, unlinkSpy).on(EV.ADD_DIR, addSpy);

      await delay(300);
      await unlink(testPath);
      await delay(300);
      await mkdir(testPath);

      await waitFor([addSpy, unlinkSpy]);
      ok(calledWith(unlinkSpy, [testPath]));
      ok(calledWith(addSpy, [testPath]));
    });
  });
  describe('watch individual files', () => {
    it('should emit `ready` when three files were added', async () => {
      const readySpy = createSpy(function readySpy() {});
      const watcher = cwatch(currentDir, options).on(EV.READY, readySpy);
      const path1 = dpath('add1.txt');
      const path2 = dpath('add2.txt');
      const path3 = dpath('add3.txt');

      watcher.add(path1);
      watcher.add(path2);
      watcher.add(path3);

      await waitForWatcher(watcher);
      // callCount is 1 on macOS, 4 on Ubuntu
      ok(readySpy.callCount >= 1);
    });
    it('should detect changes', async () => {
      const testPath = dpath('change.txt');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.CHANGE);
      await write(testPath, time());
      await waitFor([spy]);
      ok(alwaysCalledWith(spy, [testPath]));
    });
    it('should detect unlinks', async () => {
      const testPath = dpath('unlink.txt');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.UNLINK);

      await delay();
      await unlink(testPath);
      await waitFor([spy]);
      ok(calledWith(spy, [testPath]));
    });
    it('should detect unlink and re-add', async () => {
      options.ignoreInitial = true;
      const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const testPath = dpath('unlink.txt');
      const watcher = cwatch([testPath], options).on(EV.UNLINK, unlinkSpy).on(EV.ADD, addSpy);
      await waitForWatcher(watcher);

      await delay();
      await unlink(testPath);
      await waitFor([unlinkSpy]);
      ok(calledWith(unlinkSpy, [testPath]));

      await delay();
      await write(testPath, 're-added');
      await waitFor([addSpy]);
      ok(calledWith(addSpy, [testPath]));
    });
    it('should detect unlink and re-add even if ignored matches the parent (#1374)', async () => {
      options.ignoreInitial = true;
      options.ignored = (path) => !path.endsWith('.js');
      const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const testPath = dpath('unlink.js');
      await write(testPath, 'b');
      const watcher = cwatch(testPath, options).on(EV.UNLINK, unlinkSpy).on(EV.ADD, addSpy);
      await waitForWatcher(watcher);

      await delay();
      await unlink(testPath);
      await waitFor([[unlinkSpy, 1, [testPath]]]);

      await delay();
      await write(testPath, 're-added');
      await waitFor([[addSpy, 1, [testPath]]]);
    });
    it('should not error on sockets (#1391)', async () => {
      if (isWindows) return true;
      const socketPath = dpath('a.sock');
      const realSocketPath = dpath('real.sock');
      const linkPath = dpath('link.sock');
      const filePath = dpath('change.txt');
      const servers = await Promise.all([listenSocket(socketPath), listenSocket(realSocketPath)]);
      try {
        await symlink(realSocketPath, linkPath);
        for (const watched of [currentDir, socketPath, linkPath]) {
          const errorSpy = createSpy<[unknown], void>();
          const watcher = cwatch(watched, options).on(EV.ERROR, errorSpy);
          const spy = await aspy(watcher, EV.ALL);
          ok(calledWith(spy, [EV.ADD, watched === currentDir ? linkPath : watched]));
          if (watched === currentDir) {
            await delay();
            await write(filePath, time());
            await waitFor([[spy, 1, [EV.CHANGE, filePath]]]);
          }
          await watcher.close();
          deepEqual(errorSpy.calls, []);
        }
      } finally {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
      }
    });

    it('should ignore unwatched siblings', async () => {
      const testPath = dpath('add.txt');
      const siblingPath = dpath('change.txt');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ALL);

      await delay();
      await write(siblingPath, time());
      await write(testPath, time());
      await waitFor([[spy, 1, [EV.ADD, testPath]]]);
      ok(calledWith(spy, [EV.ADD, testPath]));
      ok(
        spy.calls.every((call) => call[1] === testPath),
        JSON.stringify(spy.calls.map((call) => call.slice(0, 2)))
      );
    });

    it('should detect safe-edit', async () => {
      const testPath = dpath('change.txt');
      const safePath = dpath('tmp.txt');
      await write(testPath, time());
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ALL);

      await delay();
      await write(safePath, time());
      await rename(safePath, testPath);
      await delay(300);
      await write(safePath, time());
      await rename(safePath, testPath);
      await delay(300);
      await write(safePath, time());
      await rename(safePath, testPath);
      await delay(300);
      await waitFor([spy]);
      equal(getCallsWith(spy, [EV.CHANGE, testPath]).length, 3);
    });

    // PR 682 is failing.
    describe.skip('Skipping gh-682: should detect unlink', () => {
      it('should detect unlink while watching a non-existent second file in another directory', async () => {
        const testPath = dpath('unlink.txt');
        const otherDirPath = dpath('other-dir');
        const otherPath = dpath('other-dir/other.txt');
        await mkdir(otherDirPath);
        const watcher = cwatch([testPath, otherPath], options);
        // intentionally for this test don't write write(otherPath, 'other');
        const spy = await aspy(watcher, EV.UNLINK);

        await delay();
        await unlink(testPath);
        await waitFor([spy]);
        ok(calledWith(spy, [testPath]));
      });
      it('should detect unlink and re-add while watching a second file', async () => {
        options.ignoreInitial = true;
        const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
        const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
        const testPath = dpath('unlink.txt');
        const otherPath = dpath('other.txt');
        await write(otherPath, 'other');
        const watcher = cwatch([testPath, otherPath], options)
          .on(EV.UNLINK, unlinkSpy)
          .on(EV.ADD, addSpy);
        await waitForWatcher(watcher);

        await delay();
        await unlink(testPath);
        await waitFor([unlinkSpy]);

        await delay();
        ok(calledWith(unlinkSpy, [testPath]));

        await delay();
        await write(testPath, 're-added');
        await waitFor([addSpy]);
        ok(calledWith(addSpy, [testPath]));
      });
      it('should detect unlink and re-add while watching a non-existent second file in another directory', async () => {
        options.ignoreInitial = true;
        const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
        const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
        const testPath = dpath('unlink.txt');
        const otherDirPath = dpath('other-dir');
        const otherPath = dpath('other-dir/other.txt');
        await mkdir(otherDirPath);
        // intentionally for this test don't write write(otherPath, 'other');
        const watcher = cwatch([testPath, otherPath], options)
          .on(EV.UNLINK, unlinkSpy)
          .on(EV.ADD, addSpy);
        await waitForWatcher(watcher);

        await delay();
        await unlink(testPath);
        await waitFor([unlinkSpy]);

        await delay();
        ok(calledWith(unlinkSpy, [testPath]));

        await delay();
        await write(testPath, 're-added');
        await waitFor([addSpy]);
        ok(calledWith(addSpy, [testPath]));
      });
      it('should detect unlink and re-add while watching a non-existent second file in the same directory', async () => {
        options.ignoreInitial = true;
        const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
        const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
        const testPath = dpath('unlink.txt');
        const otherPath = dpath('other.txt');
        // intentionally for this test don't write write(otherPath, 'other');
        const watcher = cwatch([testPath, otherPath], options)
          .on(EV.UNLINK, unlinkSpy)
          .on(EV.ADD, addSpy);
        await waitForWatcher(watcher);

        await delay();
        await unlink(testPath);
        await waitFor([unlinkSpy]);

        await delay();
        ok(calledWith(unlinkSpy, [testPath]));

        await delay();
        await write(testPath, 're-added');
        await waitFor([addSpy]);
        ok(calledWith(addSpy, [testPath]));
      });
      it('should detect two unlinks and one re-add', async () => {
        options.ignoreInitial = true;
        const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
        const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
        const testPath = dpath('unlink.txt');
        const otherPath = dpath('other.txt');
        await write(otherPath, 'other');
        const watcher = cwatch([testPath, otherPath], options)
          .on(EV.UNLINK, unlinkSpy)
          .on(EV.ADD, addSpy);
        await waitForWatcher(watcher);

        await delay();
        await unlink(otherPath);

        await delay();
        await unlink(testPath);
        await waitFor([[unlinkSpy, 2]]);

        await delay();
        ok(calledWith(unlinkSpy, [otherPath]));
        ok(calledWith(unlinkSpy, [testPath]));

        await delay();
        await write(testPath, 're-added');
        await waitFor([addSpy]);
        ok(calledWith(addSpy, [testPath]));
      });
      it('should detect unlink and re-add while watching a second file and a non-existent third file', async () => {
        options.ignoreInitial = true;
        const unlinkSpy = createSpy<EmitArgs, void>(function unlinkSpy() {});
        const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
        const testPath = dpath('unlink.txt');
        const otherPath = dpath('other.txt');
        const other2Path = dpath('other2.txt');
        await write(otherPath, 'other');
        // intentionally for this test don't write write(other2Path, 'other2');
        const watcher = cwatch([testPath, otherPath, other2Path], options)
          .on(EV.UNLINK, unlinkSpy)
          .on(EV.ADD, addSpy);
        await waitForWatcher(watcher);
        await delay();
        await unlink(testPath);

        await waitFor([unlinkSpy]);
        await delay();
        ok(calledWith(unlinkSpy, [testPath]));

        await delay();
        await write(testPath, 're-added');
        await waitFor([addSpy]);
        ok(calledWith(addSpy, [testPath]));
      });
    });
  });
  describe('renamed directory', () => {
    it('should emit `add` for a file in a renamed directory', async () => {
      options.ignoreInitial = true;
      const testDir = dpath('subdir');
      const testPath = dpath('subdir/add.txt');
      const renamedDir = dpath('subdir-renamed');
      const expectedPath = sp.join(renamedDir, 'add.txt');
      await mkdir(testDir);
      await write(testPath, time());
      const watcher = cwatch(currentDir, options);
      const spy = await aspy(watcher, EV.ADD);

      await delay(1000);
      await rename(testDir, renamedDir);
      await waitFor([[spy, 1, [expectedPath]]]);
      ok(calledWith(spy, [expectedPath]));
    });
  });
  describe('watch non-existent paths', () => {
    it('should watch non-existent file and detect add', async () => {
      const testPath = dpath('add.txt');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ADD);

      await delay();
      await write(testPath, time());
      await waitFor([spy]);
      ok(calledWith(spy, [testPath]));
    });
    it('should watch non-existent dir and detect addDir/add', async () => {
      const testDir = dpath('subdir');
      const testPath = dpath('subdir/add.txt');
      const watcher = cwatch(testDir, options);
      const spy = await aspy(watcher, EV.ALL);
      equal(spy.called, false);

      await delay();
      await mkdir(testDir);
      await waitFor([[spy, 1, [EV.ADD_DIR]]]);
      await write(testPath, 'hello');
      await waitFor([[spy, 1, [EV.ADD]]]);
      ok(calledWith(spy, [EV.ADD_DIR, testDir]));
      ok(calledWith(spy, [EV.ADD, testPath]));
    });
    it('should watch non-existent file even if ignored matches its parent (#1374)', async () => {
      const testPath = dpath('add.js');
      const siblingPath = dpath('sibling.txt');
      options.ignored = (path) => !path.endsWith('.js');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ALL);

      await delay();
      await write(siblingPath, time());
      await write(testPath, time());
      await waitFor([[spy, 1, [EV.ADD, testPath]]]);
      equal(calledWith(spy, [EV.ADD, siblingPath]), false);
    });
    it('should watch non-existent file even if ignored matches directories (#1374)', async () => {
      const testPath = dpath('add.txt');
      options.ignored = (_path, stats) => !!stats?.isDirectory();
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ADD);

      await delay();
      await write(testPath, time());
      await waitFor([[spy, 1, [testPath]]]);
    });
    it('should watch non-existent nested file even if ignored matches its ancestors', async () => {
      const testDir = dpath('subdir/nested');
      const testPath = sp.join(testDir, 'add.js');
      options.ignored = (path) => !path.endsWith('.js');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ADD);

      await delay();
      await mkdir(testDir, { recursive: true });
      await delay();
      await write(sp.join(testDir, 'sibling.txt'), time());
      await write(testPath, time());
      await waitFor([[spy, 1, [testPath]]]);
      equal(calledWith(spy, [sp.join(testDir, 'sibling.txt')]), false);
    });
    it('should still ignore a non-existent path that itself matches ignored', async () => {
      const testPath = dpath('add.txt');
      options.ignored = (path) => path.endsWith('.txt');
      const watcher = cwatch(testPath, options);
      const spy = await aspy(watcher, EV.ADD);

      await delay();
      await write(testPath, time());
      await delay(300);
      equal(spy.called, false);
    });
  });
  describe('not watch glob patterns', () => {
    it('should not confuse glob-like filenames with globs', async () => {
      const filePath = dpath('nota[glob].txt');
      await write(filePath, 'b');
      await delay();
      const spy = await aspy(cwatch(currentDir, options), EV.ALL);
      ok(calledWith(spy, [EV.ADD, filePath]));

      await delay();
      await write(filePath, time());
      await waitFor([[spy, 1, [EV.CHANGE, filePath]]]);
      ok(calledWith(spy, [EV.CHANGE, filePath]));
    });
    it('should treat glob-like directory names as literal directory names when globbing is disabled', async () => {
      const filePath = dpath('nota[glob]/a.txt');
      const watchPath = dpath('nota[glob]');
      const testDir = dpath('nota[glob]');
      const matchingDir = dpath('notag');
      const matchingFile = dpath('notag/b.txt');
      const matchingFile2 = dpath('notal');
      await mkdir(testDir);
      await write(filePath, 'b');
      await mkdir(matchingDir);
      await write(matchingFile, 'c');
      await write(matchingFile2, 'd');
      const watcher = cwatch(watchPath, options);
      const spy = await aspy(watcher, EV.ALL);

      ok(calledWith(spy, [EV.ADD, filePath]));
      equal(calledWith(spy, [EV.ADD_DIR, matchingDir]), false);
      equal(calledWith(spy, [EV.ADD, matchingFile]), false);
      equal(calledWith(spy, [EV.ADD, matchingFile2]), false);
      await delay();
      await write(filePath, time());

      await waitFor([[spy, 1, [EV.CHANGE, filePath]]]);
      ok(calledWith(spy, [EV.CHANGE, filePath]));
    });
    it('should treat glob-like filenames as literal filenames', async () => {
      const filePath = dpath('nota[glob]');
      // This isn't using getGlobPath because it isn't treated as a glob
      const watchPath = dpath('nota[glob]');
      const matchingDir = dpath('notag');
      const matchingFile = dpath('notag/a.txt');
      const matchingFile2 = dpath('notal');
      await write(filePath, 'b');
      await mkdir(matchingDir);
      await write(matchingFile, 'c');
      await write(matchingFile2, 'd');
      const watcher = cwatch(watchPath, options);
      const spy = await aspy(watcher, EV.ALL);

      ok(calledWith(spy, [EV.ADD, filePath]));
      equal(calledWith(spy, [EV.ADD_DIR, matchingDir]), false);
      equal(calledWith(spy, [EV.ADD, matchingFile]), false);
      equal(calledWith(spy, [EV.ADD, matchingFile2]), false);
      await delay();
      await write(filePath, time());

      await waitFor([[spy, 1, [EV.CHANGE, filePath]]]);
      ok(calledWith(spy, [EV.CHANGE, filePath]));
    });
  });
  describe('watch symlinks', () => {
    if (isWindows) return true;
    let linkedDir: string;
    beforeEach(async () => {
      linkedDir = sp.resolve(currentDir, '..', `${testId}-link`);
      await symlink(currentDir, linkedDir, isWindows ? 'dir' : undefined);
      await mkdir(dpath('subdir'));
      await write(dpath('subdir/add.txt'), 'b');
    });
    afterEach(async () => {
      await unlink(linkedDir);
    });

    it('should watch symlinked dirs', async () => {
      const dirSpy = createSpy<EmitArgs, void>(function dirSpy() {});
      const addSpy = createSpy<EmitArgs, void>(function addSpy() {});
      const watcher = cwatch(linkedDir, options).on(EV.ADD_DIR, dirSpy).on(EV.ADD, addSpy);
      await waitForWatcher(watcher);

      ok(calledWith(dirSpy, [linkedDir]));
      ok(calledWith(addSpy, [sp.join(linkedDir, 'change.txt')]));
      ok(calledWith(addSpy, [sp.join(linkedDir, 'unlink.txt')]));
    });
    it('should watch symlinked files', async () => {
      const changePath = dpath('change.txt');
      const linkPath = dpath('link.txt');
      await symlink(changePath, linkPath);
      const watcher = cwatch(linkPath, options);
      const spy = await aspy(watcher, EV.ALL);

      await write(changePath, time());
      await waitFor([[spy, 1, [EV.CHANGE]]]);
      ok(calledWith(spy, [EV.ADD, linkPath]));
      ok(calledWith(spy, [EV.CHANGE, linkPath]));
    });
    it('should follow symlinked files within a normal dir', async () => {
      const changePath = dpath('change.txt');
      const linkPath = dpath('subdir/link.txt');
      await symlink(changePath, linkPath);
      const watcher = cwatch(dpath('subdir'), options);
      const spy = await aspy(watcher, EV.ALL);

      await write(changePath, time());
      await waitFor([[spy, 1, [EV.CHANGE, linkPath]]]);
      ok(calledWith(spy, [EV.ADD, linkPath]));
      ok(calledWith(spy, [EV.CHANGE, linkPath]));
    });
    it('should watch paths with a symlinked parent', async () => {
      const testDir = sp.join(linkedDir, 'subdir');
      const testFile = sp.join(testDir, 'add.txt');
      const watcher = cwatch(testDir, options);
      const spy = await aspy(watcher, EV.ALL);

      ok(calledWith(spy, [EV.ADD_DIR, testDir]));
      ok(calledWith(spy, [EV.ADD, testFile]));
      await write(dpath('subdir/add.txt'), time());
      await waitFor([[spy, 1, [EV.CHANGE]]]);
      ok(calledWith(spy, [EV.CHANGE, testFile]));
    });
    it('should become ready without recursing indefinitely on circular symlinks', async () => {
      await symlink(currentDir, dpath('subdir/circular'), isWindows ? 'dir' : undefined);
      const watcher = cwatch(currentDir, options);
      await waitForWatcher(watcher);
      ok(Object.keys(watcher.getWatched()).length < 10);
    });
    it('should recognize changes following symlinked dirs', async () => {
      const linkedFilePath = sp.join(linkedDir, 'change.txt');
      const watcher = cwatch(linkedDir, options);
      const spy = await aspy(watcher, EV.CHANGE);
      await delay();
      await write(dpath('change.txt'), time());
      await waitFor([[spy, 1, [linkedFilePath]]]);
      ok(calledWith(spy, [linkedFilePath]));
    });
    it('should follow a symlinked dir after it is retargeted', async () => {
      options.ignoreInitial = true;
      // Two quick retargets would otherwise coalesce unlink and add into change.
      options.atomic = false;
      const watcher = cwatch(linkedDir, options);
      const spy = await aspy(watcher, EV.ALL);
      await delay();
      const retarget = async (target: string) => {
        await symlink(target, `${linkedDir}-next`);
        await rename(`${linkedDir}-next`, linkedDir);
      };

      await retarget(dpath('subdir'));
      await waitFor([[spy, 1, [EV.ADD, sp.join(linkedDir, 'add.txt')]]]);
      await delay();
      await write(dpath('subdir/add.txt'), time());
      await waitFor([[spy, 1, [EV.CHANGE, sp.join(linkedDir, 'add.txt')]]]);

      await retarget(currentDir);
      await waitFor([[spy, 1, [EV.ADD, sp.join(linkedDir, 'change.txt')]]]);
    });
    it('should watch a symlinked dir whose parent cannot be listed', async () => {
      if (process.getuid?.() === 0) return;
      const parent = dpath('search-only');
      const link = sp.join(parent, 'link');
      await mkdir(parent);
      await symlink(dpath('subdir'), link);
      await chmod(parent, 0o311);
      try {
        const watcher = cwatch(link, options);
        // aspy rejects if the watcher emits an error before it is ready.
        const spy = await aspy(watcher, EV.CHANGE);
        await write(dpath('subdir/add.txt'), time());
        await waitFor([[spy, 1, [sp.join(link, 'add.txt')]]]);
      } finally {
        await chmod(parent, 0o755);
      }
    });
    it('should follow newly created symlinks', async () => {
      options.ignoreInitial = true;
      const watcher = cwatch(currentDir, options);
      const spy = await aspy(watcher, EV.ALL);
      await delay();
      await symlink(dpath('subdir'), dpath('link'), isWindows ? 'dir' : undefined);
      await waitFor([
        [spy, 1, [EV.ADD, dpath('link/add.txt')]],
        [spy, 1, [EV.ADD_DIR, dpath('link')]],
      ]);
      ok(calledWith(spy, [EV.ADD_DIR, dpath('link')]));
      ok(calledWith(spy, [EV.ADD, dpath('link/add.txt')]));
    });
    it('should watch symlinks as files when followSymlinks:false', async () => {
      options.followSymlinks = false;
      const watcher = cwatch(linkedDir, options);
      const spy = await aspy(watcher, EV.ALL);
      equal(calledWith(spy, [EV.ADD_DIR]), false);
      ok(calledWith(spy, [EV.ADD, linkedDir]));
      equal(spy.callCount, 1);
    });
    it('should suppress an initial symlink and detect its unlink when followSymlinks:false', async () => {
      options.followSymlinks = false;
      options.ignoreInitial = true;
      const watcher = cwatch(linkedDir, options);
      const spy = await aspy(watcher, EV.ALL);

      equal(calledWith(spy, [EV.ADD, linkedDir]), false);
      await delay(100);
      await unlink(linkedDir);
      await waitFor([[spy, 1, [EV.UNLINK, linkedDir]]]);
      ok(calledWith(spy, [EV.UNLINK, linkedDir]));
      await symlink(currentDir, linkedDir, isWindows ? 'dir' : undefined);
    });
    it('should report broken symlinks when followSymlinks:false', async () => {
      options.followSymlinks = false;
      const targetDir = dpath('subdir/nonexistent');
      await mkdir(targetDir);
      await symlink(targetDir, dpath('subdir/broken'), isWindows ? 'dir' : undefined);
      await rmr(targetDir);
      await delay();

      const watcher = cwatch(dpath('subdir'), options);
      const spy = await aspy(watcher, EV.ALL);

      equal(spy.callCount, 3);
      ok(calledWith(spy, [EV.ADD_DIR, dpath('subdir')]));
      ok(calledWith(spy, [EV.ADD, dpath('subdir/add.txt')]));
      ok(calledWith(spy, [EV.ADD, dpath('subdir/broken')]));
    });
    it('should watch symlinks within a watched dir as files when followSymlinks:false', async () => {
      options.followSymlinks = false;
      // Create symlink in linkPath
      const linkPath = dpath('link');
      await symlink(dpath('subdir'), linkPath);
      const spy = await aspy(cwatch(currentDir, options), EV.ALL);
      await delay(300);
      await delay(options.usePolling ? 1200 : 300);
      await write(dpath('subdir/add.txt'), time());
      await unlink(linkPath);
      await symlink(dpath('subdir/add.txt'), linkPath);
      await waitFor([[spy, 1, [EV.CHANGE, linkPath]]]);
      equal(calledWith(spy, [EV.ADD_DIR, linkPath]), false);
      equal(calledWith(spy, [EV.ADD, dpath('link/add.txt')]), false);
      ok(calledWith(spy, [EV.ADD, linkPath]));
      ok(calledWith(spy, [EV.CHANGE, linkPath]));
    });
    it('should not reuse watcher when following a symlink to elsewhere', async () => {
      const linkedPath = dpath('outside');
      const linkedFilePath = sp.join(linkedPath, 'text.txt');
      const linkPath = dpath('subdir/subsub');
      await mkdir(linkedPath);
      await write(linkedFilePath, 'b');
      await symlink(linkedPath, linkPath);
      const watcher2 = cwatch(dpath('subdir'), options);
      await waitForWatcher(watcher2);

      await delay(options.usePolling ? 900 : undefined);
      const watchedPath = dpath('subdir/subsub/text.txt');
      const watcher = cwatch(watchedPath, options);
      const spy = await aspy(watcher, EV.ALL);

      await delay();
      await write(linkedFilePath, time());
      await waitFor([[spy, 1, [EV.CHANGE]]]);
      ok(calledWith(spy, [EV.CHANGE, watchedPath]));
    });
    it('should emit ready event even when broken symlinks are encountered', async () => {
      const targetDir = dpath('subdir/nonexistent');
      await mkdir(targetDir);
      await symlink(targetDir, dpath('subdir/broken'), isWindows ? 'dir' : undefined);
      await rmr(targetDir);
      const readySpy = createSpy(function readySpy() {});
      const watcher = cwatch(dpath('subdir'), options).on(EV.READY, readySpy);
      await waitForWatcher(watcher);
      equal(readySpy.callCount, 1);
    });
    it('should emit ready event when a symlink target path passes through a file', async () => {
      options.followSymlinks = false;
      // Resolving this link fails with ENOTDIR rather than the ENOENT of a
      // dangling one, because its target path descends into a regular file.
      await symlink(dpath('subdir/add.txt/nope'), dpath('subdir/notdir'));
      const readySpy = createSpy(function readySpy() {});
      const watcher = cwatch(dpath('subdir'), options).on(EV.READY, readySpy);
      await waitForWatcher(watcher);
      equal(readySpy.callCount, 1);
    });
  });
  describe('watch arrays of paths/globs', () => {
    it('should watch all paths in an array', async () => {
      const testPath = dpath('change.txt');
      const testDir = dpath('subdir');
      await mkdir(testDir);
      const watcher = cwatch([testDir, testPath], options);
      const spy = await aspy(watcher, EV.ALL);
      ok(calledWith(spy, [EV.ADD, testPath]));
      ok(calledWith(spy, [EV.ADD_DIR, testDir]));
      equal(calledWith(spy, [EV.ADD, dpath('unlink.txt')]), false);
      await write(testPath, time());
      await waitFor([[spy, 1, [EV.CHANGE]]]);
      ok(calledWith(spy, [EV.CHANGE, testPath]));
    });

    it('should watch changes to every file in an absolute path array (#1366)', async () => {
      const first = sp.resolve(dpath('change.txt'));
      const second = sp.resolve(dpath('unlink.txt'));
      ok(sp.isAbsolute(first));
      ok(sp.isAbsolute(second));
      options.ignoreInitial = true;
      const watcher = cwatch([first, second], options);
      const spy = await aspy(watcher, EV.CHANGE);

      await write(first, 'first absolute change');
      await waitFor([[spy, 1, [first]]]);
      await write(second, 'second absolute change');
      await waitFor([[spy, 1, [second]]]);

      equal(getCallsWith(spy, [first]).length, 1);
      equal(getCallsWith(spy, [second]).length, 1);
    });

    it('should accommodate nested arrays in input', async () => {
      const testPath = dpath('change.txt');
      const testDir = dpath('subdir');
      await mkdir(testDir);
      const watcher = cwatch([[testDir], [testPath]] as unknown as string[], options);
      const spy = await aspy(watcher, EV.ALL);
      ok(calledWith(spy, [EV.ADD, testPath]));
      ok(calledWith(spy, [EV.ADD_DIR, testDir]));
      equal(calledWith(spy, [EV.ADD, dpath('unlink.txt')]), false);
      await write(testPath, time());
      await waitFor([[spy, 1, [EV.CHANGE]]]);
      ok(calledWith(spy, [EV.CHANGE, testPath]));
    });
    it('should throw if provided any non-string paths', () => {
      throws(cwatch.bind(null, [[currentDir], /notastring/] as unknown as string[], options), {
        name: /^TypeError$/,
        message: /non-string/i,
      });
    });
  });
  describe('watch options', () => {
    describe('ignoreInitial', () => {
      describe('false', () => {
        beforeEach(() => {
          options.ignoreInitial = false;
        });
        it('should emit `add` events for preexisting files', async () => {
          const watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ADD);
          equal(spy.callCount, 2);
        });
        it('should emit `addDir` event for watched dir', async () => {
          const watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ADD_DIR);
          equal(spy.callCount, 1);
          ok(calledWith(spy, [currentDir]));
        });
        it('should emit `addDir` events for preexisting dirs', async () => {
          await mkdir(dpath('subdir'));
          await mkdir(dpath('subdir/subsub'));
          const watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ADD_DIR);
          ok(calledWith(spy, [currentDir]));
          ok(calledWith(spy, [dpath('subdir')]));
          ok(calledWith(spy, [dpath('subdir/subsub')]));
          equal(spy.calls.length, 3);
        });
      });
      describe('true', () => {
        beforeEach(() => {
          options.ignoreInitial = true;
        });
        it('should ignore initial add events', async () => {
          const watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ADD);
          await delay();
          equal(spy.called, false);
        });
        it('should ignore add events on a subsequent .add()', async () => {
          const watcher = cwatch(dpath('subdir'), options);
          const spy = await aspy(watcher, EV.ADD);
          watcher.add(currentDir);
          await delay(1000);
          equal(spy.called, false);
        });
        it('should notice when a file appears in an empty directory', async () => {
          const testDir = dpath('subdir');
          const testPath = dpath('subdir/add.txt');
          const spy = await aspy(cwatch(currentDir, options), EV.ADD);
          equal(spy.called, false);
          await mkdir(testDir);
          await write(testPath, time());
          await waitFor([spy]);
          equal(spy.callCount, 1);
          ok(calledWith(spy, [testPath]));
        });
        it('should emit a change on a preexisting file as a change', async () => {
          const testPath = dpath('change.txt');
          const spy = await aspy(cwatch(currentDir, options), EV.ALL);
          equal(spy.called, false);
          await write(testPath, time());
          await waitFor([[spy, 1, [EV.CHANGE, testPath]]]);
          ok(calledWith(spy, [EV.CHANGE, testPath]));
          equal(calledWith(spy, [EV.ADD]), false);
        });
        it('should not emit for preexisting dirs when depth is 0', async () => {
          options.depth = 0;
          const testPath = dpath('add.txt');
          await mkdir(dpath('subdir'));

          await delay(200);
          const spy = await aspy(cwatch(currentDir, options), EV.ALL);
          await write(testPath, time());
          await waitFor([spy]);

          await delay(200);
          ok(calledWith(spy, [EV.ADD, testPath]));
          equal(calledWith(spy, [EV.ADD_DIR]), false);
        });
      });
    });
    describe('ignored', () => {
      it('should check ignore after stating', async () => {
        options.ignored = (path, stats) => {
          if (normalizeTestPath(path) === normalizeTestPath(testDir) || !stats) return false;
          return stats.isDirectory();
        };
        const testDir = dpath('subdir');
        await mkdir(testDir);
        await write(sp.join(testDir, 'add.txt'), '');
        await mkdir(sp.join(testDir, 'subsub'));
        await write(sp.join(testDir, 'subsub', 'ab.txt'), '');
        const watcher = cwatch(testDir, options);
        const spy = await aspy(watcher, EV.ADD);
        equal(spy.callCount, 1);
        ok(calledWith(spy, [sp.join(testDir, 'add.txt')]));
      });
      it('should not ignore a nested file that shares an ignored top-level name', async () => {
        const nestedFile = dpath('subdir/add.txt');
        options.ignored = dpath('add.txt');
        await mkdir(dpath('subdir'));
        await write(dpath('add.txt'), 'a');
        await write(nestedFile, 'b');
        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        ok(calledWith(spy, [EV.ADD, nestedFile]));
        equal(calledWith(spy, [EV.ADD, dpath('add.txt')]), false);
      });
      it('should not choke on an ignored watch path', async () => {
        options.ignored = () => {
          return true;
        };
        await waitForWatcher(cwatch(currentDir, options));
      });
      it('should ignore the contents of ignored dirs', async () => {
        const testDir = dpath('subdir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = testDir;
        await mkdir(testDir);
        await write(testFile, 'b');
        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await delay();
        await write(testFile, time());

        await delay(300);
        equal(calledWith(spy, [EV.ADD_DIR, testDir]), false);
        equal(calledWith(spy, [EV.ADD, testFile]), false);
        equal(calledWith(spy, [EV.CHANGE, testFile]), false);
      });
      it('should ignore relative paths without explicit cwd', async () => {
        const testDir = dpath('ignored-dir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = 'ignored-dir';
        await mkdir(testDir);
        await write(testFile, 'b');
        const prevCwd = process.cwd();
        process.chdir(currentDir);
        try {
          const watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ALL);

          await delay();
          await write(testFile, time());

          await delay(300);
          equal(calledWith(spy, [EV.ADD_DIR, testDir]), false);
          equal(calledWith(spy, [EV.ADD, testFile]), false);
          equal(calledWith(spy, [EV.CHANGE, testFile]), false);
        } finally {
          process.chdir(prevCwd);
        }
      });
      it('should ignore paths when watching a relative path without explicit cwd', async () => {
        const testDir = dpath('ignored-dir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = 'ignored-dir';
        await mkdir(testDir);
        await write(testFile, 'b');
        const prevCwd = process.cwd();
        process.chdir(currentDir);
        try {
          const watcher = cwatch('.', options);
          const spy = await aspy(watcher, EV.ALL);

          await delay();
          await write(testFile, time());

          await delay(300);
          equal(calledWith(spy, [EV.ADD_DIR, 'ignored-dir']), false);
          equal(calledWith(spy, [EV.ADD, sp.join('ignored-dir', 'add.txt')]), false);
          equal(calledWith(spy, [EV.CHANGE, sp.join('ignored-dir', 'add.txt')]), false);
        } finally {
          process.chdir(prevCwd);
        }
      });
      it('should ignore directory paths specified with a trailing slash', async () => {
        const testDir = dpath('ignored-dir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = `${testDir}${sp.sep}`;
        await mkdir(testDir);
        await write(testFile, 'b');

        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await delay();
        await write(testFile, time());

        await delay(300);
        equal(calledWith(spy, [EV.ADD_DIR, testDir]), false);
        equal(calledWith(spy, [EV.ADD, testFile]), false);
        equal(calledWith(spy, [EV.CHANGE, testFile]), false);
      });
      it('should ignore relative paths from a symlinked working directory', async () => {
        if (isWindows) return;
        const alias = `${currentDir}-alias`;
        const testDir = sp.join(alias, 'ignored-dir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = 'ignored-dir';
        await mkdir(dpath('ignored-dir'));
        await write(dpath('ignored-dir/add.txt'), 'b');
        await symlink(currentDir, alias, 'dir');
        const prevCwd = process.cwd();
        let watcher: chokidar.FSWatcher | undefined;
        process.chdir(alias);
        try {
          watcher = cwatch(alias, options);
          const spy = await aspy(watcher, EV.ALL);

          await write(testFile, time());
          await delay(300);
          equal(calledWith(spy, [EV.ADD_DIR, testDir]), false);
          equal(calledWith(spy, [EV.ADD, testFile]), false);
          equal(calledWith(spy, [EV.CHANGE, testFile]), false);
        } finally {
          process.chdir(prevCwd);
          await watcher?.close();
          await unlink(alias);
        }
      });
      it('should ignore unlink of a file ignored by real path under a symlinked root', async () => {
        if (isWindows) return;
        const alias = `${currentDir}-alias`;
        const aliasFile = sp.join(alias, 'ignored.txt');
        await write(dpath('ignored.txt'), 'b');
        options.ignored = sp.join(await realpath(currentDir), 'ignored.txt');
        await symlink(currentDir, alias, 'dir');
        let watcher: chokidar.FSWatcher | undefined;
        try {
          watcher = cwatch(alias, options);
          const spy = await aspy(watcher, EV.ALL);

          await unlink(dpath('ignored.txt'));
          await delay(300);
          equal(calledWith(spy, [EV.ADD, aliasFile]), false);
          equal(calledWith(spy, [EV.UNLINK, aliasFile]), false);
        } finally {
          await watcher?.close();
          await unlink(alias);
        }
      });
      it('should ignore a symlink pointing to an ignored directory', async () => {
        const secretDir = dpath('secret');
        const secretFile = sp.join(secretDir, 'key.txt');
        const publicDir = dpath('public');
        const publicFile = sp.join(publicDir, 'a.txt');
        const linkDir = sp.join(publicDir, 'link');
        const linkedSecretFile = sp.join(linkDir, 'key.txt');
        options.ignored = secretDir;
        await mkdir(secretDir);
        await mkdir(publicDir);
        await write(secretFile, 'secret');
        await write(publicFile, 'public');
        await symlink(secretDir, linkDir, isWindows ? 'junction' : 'dir');

        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await write(secretFile, time());
        await write(sp.join(secretDir, 'new.txt'), 'added');
        await delay(300);

        ok(calledWith(spy, [EV.ADD, publicFile]));
        equal(calledWith(spy, [EV.ADD_DIR, secretDir]), false);
        equal(calledWith(spy, [EV.ADD_DIR, linkDir]), false);
        equal(calledWith(spy, [EV.ADD, secretFile]), false);
        equal(calledWith(spy, [EV.ADD, linkedSecretFile]), false);
        equal(calledWith(spy, [EV.CHANGE, linkedSecretFile]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(linkDir, 'new.txt')]), false);
      });
      it('should ignore symlinks pointing inside an ignored directory', async () => {
        const secretDir = dpath('secret');
        const nestedDir = sp.join(secretDir, 'nested');
        const secretFile = sp.join(secretDir, 'key.txt');
        const deepFile = sp.join(nestedDir, 'deep.txt');
        const publicDir = dpath('public');
        const publicFile = sp.join(publicDir, 'a.txt');
        const subLink = sp.join(publicDir, 'sub-link');
        const fileLink = sp.join(publicDir, 'file-link');
        options.ignored = secretDir;
        await mkdir(nestedDir, { recursive: true });
        await mkdir(publicDir);
        await write(secretFile, 'secret');
        await write(deepFile, 'deep');
        await write(publicFile, 'public');
        await symlink(nestedDir, subLink, isWindows ? 'junction' : 'dir');
        if (!isWindows) await symlink(secretFile, fileLink);

        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await write(secretFile, time());
        await write(deepFile, time());
        await delay(300);

        ok(calledWith(spy, [EV.ADD, publicFile]));
        equal(calledWith(spy, [EV.ADD_DIR, subLink]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(subLink, 'deep.txt')]), false);
        equal(calledWith(spy, [EV.CHANGE, sp.join(subLink, 'deep.txt')]), false);
        equal(calledWith(spy, [EV.ADD, fileLink]), false);
        equal(calledWith(spy, [EV.CHANGE, fileLink]), false);
      });
      it('should ignore symlinks to an ignored directory created or retargeted at runtime', async () => {
        const secretDir = dpath('secret');
        const secretFile = sp.join(secretDir, 'key.txt');
        const allowedDir = dpath('allowed');
        const allowedFile = sp.join(allowedDir, 'ok.txt');
        const publicDir = dpath('public');
        const lateLink = sp.join(publicDir, 'late-link');
        const swapLink = sp.join(publicDir, 'swap');
        options.ignored = secretDir;
        await mkdir(secretDir);
        await mkdir(allowedDir);
        await mkdir(publicDir);
        await write(secretFile, 'secret');
        await write(allowedFile, 'ok');
        await symlink(allowedDir, swapLink, isWindows ? 'junction' : 'dir');

        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);
        ok(calledWith(spy, [EV.ADD_DIR, swapLink]));
        ok(calledWith(spy, [EV.ADD, sp.join(swapLink, 'ok.txt')]));

        await symlink(secretDir, lateLink, isWindows ? 'junction' : 'dir');
        if (isWindows) {
          await rmr(swapLink);
          await waitFor([[spy, 1, [EV.UNLINK_DIR, swapLink]]]);
          for (let attempt = 0; ; attempt++) {
            try {
              await symlink(secretDir, swapLink, 'junction');
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt >= 20) throw error;
              await delay(50);
            }
          }
        } else {
          const tempLink = sp.join(publicDir, 'tmp-swap');
          await symlink(secretDir, tempLink, 'dir');
          await rename(tempLink, swapLink);
        }
        await delay(options.usePolling ? 400 : 150);
        await write(secretFile, time());
        await write(sp.join(secretDir, 'new.txt'), 'secret-new');
        await delay(options.usePolling ? 400 : 200);

        equal(calledWith(spy, [EV.ADD_DIR, lateLink]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(lateLink, 'key.txt')]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(swapLink, 'key.txt')]), false);
        equal(calledWith(spy, [EV.CHANGE, sp.join(swapLink, 'key.txt')]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(swapLink, 'new.txt')]), false);
      });
      it('should ignore a symlink to an ignored directory when ignored uses a symlinked path', async () => {
        if (isWindows) return;
        const alias = `${currentDir}-alias`;
        const secretDir = dpath('secret');
        const secretFile = sp.join(secretDir, 'key.txt');
        const publicDir = dpath('public');
        const linkDir = sp.join(publicDir, 'link');
        await mkdir(secretDir);
        await mkdir(publicDir);
        await write(secretFile, 'secret');
        await symlink(currentDir, alias, 'dir');
        await symlink(secretDir, linkDir, 'dir');
        options.ignored = sp.join(alias, 'secret');
        let watcher: chokidar.FSWatcher | undefined;
        try {
          watcher = cwatch(currentDir, options);
          const spy = await aspy(watcher, EV.ALL);

          await write(secretFile, time());
          await delay(300);
          equal(calledWith(spy, [EV.ADD_DIR, secretDir]), false);
          equal(calledWith(spy, [EV.ADD_DIR, linkDir]), false);
          equal(calledWith(spy, [EV.ADD, sp.join(linkDir, 'key.txt')]), false);
          equal(calledWith(spy, [EV.CHANGE, sp.join(linkDir, 'key.txt')]), false);
        } finally {
          await watcher?.close();
          await unlink(alias);
        }
      });
      it('should watch unfollowed symlink entries without descending when followSymlinks is false', async () => {
        if (isWindows) return;
        const secretDir = dpath('secret');
        const secretFile = sp.join(secretDir, 'key.txt');
        const publicDir = dpath('public');
        const linkDir = sp.join(publicDir, 'link');
        options.ignored = secretDir;
        options.followSymlinks = false;
        await mkdir(secretDir);
        await mkdir(publicDir);
        await write(secretFile, 'secret');
        await symlink(secretDir, linkDir, 'dir');

        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        ok(calledWith(spy, [EV.ADD, linkDir]));
        equal(calledWith(spy, [EV.ADD_DIR, linkDir]), false);
        equal(calledWith(spy, [EV.ADD, sp.join(linkDir, 'key.txt')]), false);
      });
      it('should ignore contents of relative dir with cwd set', async () => {
        const testDir = dpath('subdir');
        const testFile = sp.join(testDir, 'add.txt');
        options.ignored = 'subdir';
        options.cwd = currentDir;
        await mkdir(testDir);
        await write(testFile, 'b');
        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await delay();
        await write(testFile, time());

        await delay(300);
        equal(calledWith(spy, [EV.ADD_DIR, testDir]), false);
        equal(calledWith(spy, [EV.ADD, testFile]), false);
        equal(calledWith(spy, [EV.CHANGE, testFile]), false);
      });
      it('should allow regex/fn ignores', async () => {
        options.cwd = currentDir;
        options.ignored = /add/;

        await write(dpath('add.txt'), 'b');
        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);

        await delay();
        await write(dpath('add.txt'), time());
        await write(dpath('change.txt'), time());

        await waitFor([[spy, 1, [EV.CHANGE, 'change.txt']]]);
        equal(calledWith(spy, [EV.ADD, 'add.txt']), false);
        equal(calledWith(spy, [EV.CHANGE, 'add.txt']), false);
        ok(calledWith(spy, [EV.ADD, 'change.txt']));
        ok(calledWith(spy, [EV.CHANGE, 'change.txt']));
      });
    });
    describe('depth', () => {
      beforeEach(async () => {
        await mkdir(dpath('subdir'));
        await write(dpath('subdir/add.txt'), 'b');
        await delay();
        await mkdir(dpath('subdir/subsub'));
        await write(dpath('subdir/subsub/ab.txt'), 'b');
        await delay();
      });
      it('should not recurse if depth is 0', async () => {
        options.depth = 0;
        const watcher = cwatch(currentDir, options);
        const spy = await aspy(watcher, EV.ALL);
        await write(dpath('subdir/add.txt'), time());
        await waitFor([[spy, 4]]);
        ok(calledWith(spy, [EV.ADD_DIR, currentDir]));
        ok(calledWith(spy, [EV.ADD_DIR, dpath('subdir')]));
        ok(calledWith(spy, [EV.ADD, dpath('change.txt')]));
        ok(calledWith(spy, [EV.ADD, dpath('unlink.txt')]));
        equal(calledWith(spy, [EV.CHANGE, dpath('subdir/add.txt')]), false);
        if (!macosFswatch) {
          equal(spy.calls.filter(([event]) => event === EV.ADD || event === EV.ADD_DIR).length, 4);
        }
      });
      it('should recurse to specified depth', async () => {
        options.depth = 1;
        const addPath = dpath('subdir/add.txt');
        const changePath = dpath('change.txt');
        const ignoredPath = dpath('subdir/subsub/ab.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await delay();
        await write(dpath('change.txt'), time());
        await write(addPath, time());
        await write(ignoredPath, time());
        await waitFor([
          [spy, 1, [EV.CHANGE, addPath]],
          [spy, 1, [EV.CHANGE, changePath]],
        ]);
        ok(calledWith(spy, [EV.ADD_DIR, dpath('subdir/subsub')]));
        ok(calledWith(spy, [EV.CHANGE, changePath]));
        ok(calledWith(spy, [EV.CHANGE, addPath]));
        equal(calledWith(spy, [EV.ADD, ignoredPath]), false);
        equal(calledWith(spy, [EV.CHANGE, ignoredPath]), false);
        if (!macosFswatch) {
          equal(getCallsWith(spy, [EV.CHANGE, changePath]).length, 1);
          equal(getCallsWith(spy, [EV.CHANGE, addPath]).length, 1);
        }
      });
      it('should respect depth setting when following symlinks', async () => {
        if (isWindows) return true; // skip on windows
        options.depth = 1;
        await symlink(dpath('subdir'), dpath('link'), isWindows ? 'dir' : undefined);
        await delay();
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        ok(calledWith(spy, [EV.ADD_DIR, dpath('link')]));
        ok(calledWith(spy, [EV.ADD_DIR, dpath('link/subsub')]));
        ok(calledWith(spy, [EV.ADD, dpath('link/add.txt')]));
        equal(calledWith(spy, [EV.ADD, dpath('link/subsub/ab.txt')]), false);
      });
      it('should respect depth setting when following a new symlink', async () => {
        if (isWindows) return true; // skip on windows
        options.depth = 1;
        options.ignoreInitial = true;
        const linkPath = dpath('link');
        const dirPath = dpath('link/subsub');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await symlink(dpath('subdir'), linkPath, isWindows ? 'dir' : undefined);
        await waitFor([
          [spy, 3],
          [spy, 1, [EV.ADD_DIR, dirPath]],
        ]);
        ok(calledWith(spy, [EV.ADD_DIR, linkPath]));
        ok(calledWith(spy, [EV.ADD_DIR, dirPath]));
        ok(calledWith(spy, [EV.ADD, dpath('link/add.txt')]));
        equal(spy.calls.length, 3);
      });
      it('should correctly handle dir events when depth is 0', async () => {
        options.depth = 0;
        const subdir2 = dpath('subdir2');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        ok(calledWith(spy, [EV.ADD_DIR, currentDir]));
        ok(calledWith(spy, [EV.ADD_DIR, dpath('subdir')]));
        await mkdir(subdir2);
        await waitFor([[spy, 3, [EV.ADD_DIR]]]);
        equal(getCallsWith(spy, [EV.ADD_DIR]).length, 3);

        await rmr(subdir2);
        await waitFor([[spy, 1, [EV.UNLINK_DIR]]]);
        await delay();
        ok(calledWith(spy, [EV.UNLINK_DIR, subdir2]));
        equal(getCallsWith(spy, [EV.UNLINK_DIR]).length, 1);
      });
    });
    describe('atomic', () => {
      beforeEach(() => {
        options.atomic = true;
        options.ignoreInitial = true;
      });
      it('should ignore vim/emacs/Sublime swapfiles', async () => {
        const swapPaths = [dpath('.change.txt.swp'), dpath('add.txt~'), dpath('.subl5f4.tmp')];
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(swapPaths[0], 'a'); // vim
        await write(swapPaths[1], 'a'); // vim/emacs
        await write(swapPaths[2], 'a'); // sublime
        await delay(300);
        await write(swapPaths[0], 'c');
        await write(swapPaths[1], 'c');
        await write(swapPaths[2], 'c');
        await delay(300);
        await unlink(swapPaths[0]);
        await unlink(swapPaths[1]);
        await unlink(swapPaths[2]);
        await delay(300);
        equal(
          spy.calls.some(([, path]) => swapPaths.includes(path)),
          false
        );
      });
      it('should report a file replaced by a directory as unlink, then addDir', async () => {
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await unlink(dpath('unlink.txt'));
        await delay();
        await mkdir(dpath('unlink.txt'));
        await waitFor([
          [spy, 1, [EV.UNLINK, dpath('unlink.txt')]],
          [spy, 1, [EV.ADD_DIR, dpath('unlink.txt')]],
        ]);
        const events = spy.calls
          .filter(([, path]) => path === dpath('unlink.txt'))
          .map(([event]) => event);
        deepEqual(events, [EV.UNLINK, EV.ADD_DIR]);
      });
      it('should ignore stale tilde files', async () => {
        options.ignoreInitial = false;
        await write(dpath('old.txt~'), 'a');
        await delay();
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        equal(calledWith(spy, [dpath('old.txt')]), false);
        equal(calledWith(spy, [dpath('old.txt~')]), false);
      });
    });
    describe('cwd', () => {
      it('should emit relative paths based on cwd', async () => {
        options.cwd = currentDir;
        const watcher = cwatch('.', options);
        const spy = await aspy(watcher, EV.ALL);
        await unlink(dpath('unlink.txt'));
        await write(dpath('change.txt'), time());
        await waitFor([
          [spy, 1, [EV.UNLINK, 'unlink.txt']],
          [spy, 1, [EV.CHANGE, 'change.txt']],
        ]);
        ok(calledWith(spy, [EV.ADD, 'change.txt']));
        ok(calledWith(spy, [EV.ADD, 'unlink.txt']));
        ok(calledWith(spy, [EV.CHANGE, 'change.txt']));
        ok(calledWith(spy, [EV.UNLINK, 'unlink.txt']));
      });
      it('should emit `addDir` with alwaysStat for renamed directory', async () => {
        options.cwd = currentDir;
        options.alwaysStat = true;
        options.ignoreInitial = true;
        const spy = createSpy();
        const testDir = dpath('subdir');
        const renamedDir = dpath('subdir-renamed');

        await mkdir(testDir);
        const watcher = cwatch('.', options);

        await new Promise<void>((resolve) => {
          setTimeout(async () => {
            watcher.on(EV.ADD_DIR, spy);
            await rename(testDir, renamedDir);
            resolve();
          }, 1000);
        });

        await waitFor([spy]);
        equal(spy.callCount, 1);
        ok(calledWith(spy, ['subdir-renamed']));
        ok(spy.calls[0][1]); // stats
      });
      it('should allow separate watchers to have different cwds', async () => {
        options.cwd = currentDir;
        const options2: chokidar.ChokidarOptions = {};
        Object.keys(options).forEach((key) => {
          (options2 as Record<PropertyKey, unknown>)[key] =
            options[key as keyof chokidar.ChokidarOptions];
        });
        options2.cwd = dpath('subdir');
        const watcher = cwatch(gpath('.'), options);
        const spy1 = await aspy(watcher, EV.ALL);

        await delay();
        const watcher2 = cwatch(currentDir, options2);
        const spy2 = await aspy(watcher2, EV.ALL);

        await unlink(dpath('unlink.txt'));
        await write(dpath('change.txt'), time());
        await waitFor([
          [spy1, 1, [EV.CHANGE, 'change.txt']],
          [spy1, 1, [EV.UNLINK, 'unlink.txt']],
          [spy2, 1, [EV.CHANGE, sp.join('..', 'change.txt')]],
          [spy2, 1, [EV.UNLINK, sp.join('..', 'unlink.txt')]],
        ]);
        ok(calledWith(spy1, [EV.CHANGE, 'change.txt']));
        ok(calledWith(spy1, [EV.UNLINK, 'unlink.txt']));
        ok(calledWith(spy2, [EV.ADD, sp.join('..', 'change.txt')]));
        ok(calledWith(spy2, [EV.ADD, sp.join('..', 'unlink.txt')]));
        ok(calledWith(spy2, [EV.CHANGE, sp.join('..', 'change.txt')]));
        ok(calledWith(spy2, [EV.UNLINK, sp.join('..', 'unlink.txt')]));
      });
      it('should ignore files even with cwd', async () => {
        options.cwd = currentDir;
        options.ignored = ['ignored-option.txt', 'ignored.txt'];
        const files = ['.'];
        await write(dpath('change.txt'), 'hello');
        await write(dpath('ignored.txt'), 'ignored');
        await write(dpath('ignored-option.txt'), 'ignored option');
        const watcher = cwatch(files, options);

        const spy = await aspy(watcher, EV.ALL);
        await write(dpath('ignored.txt'), time());
        await write(dpath('ignored-option.txt'), time());
        await unlink(dpath('ignored.txt'));
        await unlink(dpath('ignored-option.txt'));
        await delay();
        await write(dpath('change.txt'), EV.CHANGE);
        await waitFor([[spy, 1, [EV.CHANGE, 'change.txt']]]);
        ok(calledWith(spy, [EV.ADD, 'change.txt']));
        equal(calledWith(spy, [EV.ADD, 'ignored.txt']), false);
        equal(calledWith(spy, [EV.ADD, 'ignored-option.txt']), false);
        equal(calledWith(spy, [EV.CHANGE, 'ignored.txt']), false);
        equal(calledWith(spy, [EV.CHANGE, 'ignored-option.txt']), false);
        equal(calledWith(spy, [EV.UNLINK, 'ignored.txt']), false);
        equal(calledWith(spy, [EV.UNLINK, 'ignored-option.txt']), false);
        ok(calledWith(spy, [EV.CHANGE, 'change.txt']));
      });
    });
    describe('ignorePermissionErrors', () => {
      let filePath: string;
      beforeEach(async () => {
        filePath = dpath('add.txt');
        const PERM_R = 0o200;
        await write(filePath, 'b', { mode: PERM_R });
        await delay();
      });
      describe('false', () => {
        beforeEach(() => {
          options.ignorePermissionErrors = false;
          // chokidar_watch();
        });
        it('should attempt observation and report actual permission errors', async () => {
          if (isWindows) return true;
          const addSpy = createSpy<EmitArgs, void>();
          const watcher = cwatch(currentDir, options).on(EV.ADD, addSpy);
          const outcome = await new Promise<Error | undefined>((resolve) => {
            watcher.once(EV.ERROR, (error) => resolve(error as Error));
            watcher.once(EV.READY, () => resolve(undefined));
          });

          if (outcome) {
            ok(['EACCES', 'EPERM'].includes((outcome as NodeJS.ErrnoException).code || ''));
          } else {
            ok(calledWith(addSpy, [filePath]));
          }
        });
      });
      describe('true', () => {
        beforeEach(() => {
          options.ignorePermissionErrors = true;
        });
        it('should watch unreadable files if possible', async () => {
          const spy = await aspy(cwatch(currentDir, options), EV.ALL);
          ok(calledWith(spy, [EV.ADD, filePath]));
        });
        it('should not choke on non-existent files', async () => {
          const watcher = cwatch(dpath('nope.txt'), options);
          await waitForWatcher(watcher);
        });
      });
    });
    describe('awaitWriteFinish', () => {
      beforeEach(() => {
        options.awaitWriteFinish = { stabilityThreshold: 500 };
        options.ignoreInitial = true;
      });
      it('should use default options if none given', () => {
        options.awaitWriteFinish = true;
        const watcher = cwatch(currentDir, options);
        equal((watcher.options.awaitWriteFinish as chokidar.AWF).pollInterval, 100);
        equal((watcher.options.awaitWriteFinish as chokidar.AWF).stabilityThreshold, 2000);
      });
      it('should not emit add event before a file is fully written', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello');
        await delay(200);
        equal(calledWith(spy, [EV.ADD]), false);
      });
      it('should wait for the file to be fully written before emitting the add event', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello');

        await delay(300);
        equal(calledWith(spy, [EV.ADD, testPath]), false);
        await waitFor([[spy, 1, [EV.ADD, testPath]]]);
        ok(calledWith(spy, [EV.ADD, testPath]));
      });
      it('should emit with the final stats', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello ');

        await delay(300);
        appendFile(testPath, 'world!');

        await waitFor([[spy, 1, [EV.ADD, testPath]]]);
        const addCalls = getCallsWith(spy, [EV.ADD, testPath]);
        equal(addCalls[0][2].size, 12);
      });
      it('should not emit change event while a file has not been fully written', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello');
        await delay(100);
        await write(testPath, 'edit');
        await delay(200);
        equal(calledWith(spy, [EV.CHANGE, testPath]), false);
      });
      it('should not emit change event before an existing file is fully updated', async () => {
        const testPath = dpath('change.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello');
        await delay(300);
        equal(calledWith(spy, [EV.CHANGE, testPath]), false);
      });
      it('should wait for an existing file to be fully updated before emitting the change event', async () => {
        const testPath = dpath('change.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        write(testPath, 'hello');

        await delay(300);
        equal(calledWith(spy, [EV.CHANGE, testPath]), false);
        await waitFor([[spy, 1, [EV.CHANGE, testPath]]]);
        ok(calledWith(spy, [EV.CHANGE, testPath]));
      });
      it('should emit change event after the file is fully written', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await delay();
        await write(testPath, 'hello');

        await waitFor([[spy, 1, [EV.ADD, testPath]]]);
        ok(calledWith(spy, [EV.ADD, testPath]));
        await write(testPath, 'edit');
        await waitFor([[spy, 1, [EV.CHANGE, testPath]]]);
        ok(calledWith(spy, [EV.CHANGE, testPath]));
      });
      it('should not raise any event for a file that was deleted before fully written', async () => {
        const testPath = dpath('add.txt');
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'hello');
        await delay(100);
        await unlink(testPath);
        await delay(400);
        deepEqual(
          spy.calls.filter((call) => typeof call[0] === 'string' && call[1] === testPath),
          []
        );
      });
      it('should be compatible with the cwd option', async () => {
        const testPath = dpath('subdir/add.txt');
        const filename = sp.basename(testPath);
        options.cwd = sp.dirname(testPath);
        await mkdir(options.cwd);

        await delay(200);
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);

        await delay(400);
        await write(testPath, 'hello');

        await waitFor([[spy, 1, [EV.ADD, filename]]]);
        ok(calledWith(spy, [EV.ADD, filename]));
      });
      it('should still emit initial add events', async () => {
        options.ignoreInitial = false;
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        ok(calledWith(spy, [EV.ADD]));
        ok(calledWith(spy, [EV.ADD_DIR]));
      });
      it('should emit an unlink event when a file is updated and deleted just after that', async () => {
        const testPath = dpath('subdir/add.txt');
        const filename = sp.basename(testPath);
        options.cwd = sp.dirname(testPath);
        await mkdir(options.cwd);
        await delay();
        await write(testPath, 'hello');
        await delay();
        const spy = await aspy(cwatch(currentDir, options), EV.ALL);
        await write(testPath, 'edit');
        await delay();
        await unlink(testPath);
        await waitFor([[spy, 1, [EV.UNLINK]]]);
        ok(calledWith(spy, [EV.UNLINK, filename]));
        equal(calledWith(spy, [EV.CHANGE, filename]), false);
      });
    });
  });
  describe('getWatched', () => {
    for (const relative of [true, false]) {
      it(`should list a __proto__ directory with ${relative ? 'cwd' : 'absolute'} keys`, async () => {
        const names = ['__proto__', 'constructor', 'hasOwnProperty', 'toString'];
        for (const name of names) await mkdir(dpath(name));
        await write(dpath('__proto__/b.txt'), 'b');
        await write(dpath('__proto__/a.txt'), 'a');
        if (relative) options.cwd = currentDir;
        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);

        const watched = watcher.getWatched();
        const key = (name: string) => (relative ? name : dpath(name));
        equal(Object.getPrototypeOf(watched), null);
        ok(Object.hasOwn(watched, key('__proto__')));
        deepEqual(watched[key('__proto__')], ['a.txt', 'b.txt']);
        for (const name of names.slice(1)) deepEqual(watched[key(name)], []);
        const json = JSON.parse(JSON.stringify(watched));
        ok(Object.hasOwn(json, key('__proto__')));
        deepEqual(json[key('__proto__')], ['a.txt', 'b.txt']);
        deepEqual(
          watched[relative ? '.' : currentDir],
          [...names, 'change.txt', 'unlink.txt'].sort()
        );
      });
    }
    it('should return the watched paths', async () => {
      const expected: Record<string, string[]> = Object.create(null);
      expected[sp.dirname(currentDir)] = [testId.toString()];
      expected[currentDir] = ['change.txt', 'unlink.txt'];
      const watcher = cwatch(currentDir, options);
      await waitForWatcher(watcher);
      deepEqual(watcher.getWatched(), expected);
    });
    it('should set keys relative to cwd & include added paths', async () => {
      options.cwd = currentDir;
      const expected = Object.assign(Object.create(null), {
        '.': ['change.txt', 'subdir', 'unlink.txt'],
        '..': [testId.toString()],
        subdir: [],
      });
      await mkdir(dpath('subdir'));
      const watcher = cwatch(currentDir, options);
      await waitForWatcher(watcher);
      deepEqual(watcher.getWatched(), expected);
    });
  });
  describe('unwatch', () => {
    beforeEach(async () => {
      options.ignoreInitial = true;
      await mkdir(dpath('subdir'));
      await delay();
    });
    it('should stop watching unwatched paths', async () => {
      const watchPaths = [dpath('subdir'), dpath('change.txt')];
      const changedFile = dpath('change.txt');
      const watcher = cwatch(watchPaths, options);
      const spy = await aspy(watcher, EV.ALL);
      watcher.unwatch(dpath('subdir'));

      await delay();
      await write(dpath('subdir/add.txt'), time());
      await write(changedFile, time());
      await waitFor([[spy, 1, [EV.CHANGE, changedFile]]]);

      await delay(300);
      ok(calledWith(spy, [EV.CHANGE, changedFile]));
      equal(calledWith(spy, [EV.ADD]), false);
    });
    it('should not create directory entries when unwatching an untracked path', async () => {
      const watcher = cwatch(currentDir, options);
      await waitForWatcher(watcher);
      const untrackedDir = dpath('never-watched');

      watcher.unwatch(sp.join(untrackedDir, 'file.txt'));
      equal(internals(watcher).watched.has(internals(watcher).logicalKey(untrackedDir)), false);
    });
    it('should ignore unwatched paths that are a subset of watched paths', async () => {
      const subdirRel = sp.relative(process.cwd(), dpath('subdir'));
      const unlinkFile = dpath('unlink.txt');
      const addFile = dpath('subdir/add.txt');
      const changedFile = dpath('change.txt');
      const watcher = cwatch(currentDir, options);
      const spy = await aspy(watcher, EV.ALL);

      // test with both relative and absolute paths
      watcher.unwatch([subdirRel, gpath('unlink.txt')]);

      await delay();
      await unlink(unlinkFile);
      await write(addFile, time());
      await write(changedFile, time());
      await waitFor([[spy, 1, [EV.CHANGE, changedFile]]]);

      await delay(300);
      ok(calledWith(spy, [EV.CHANGE, changedFile]));
      equal(calledWith(spy, [EV.ADD, addFile]), false);
      equal(calledWith(spy, [EV.UNLINK, unlinkFile]), false);
    });
    it('should unwatch relative paths', async () => {
      const fixturesDir = sp.relative(process.cwd(), currentDir);
      const subdir = sp.join(fixturesDir, 'subdir');
      const changeFile = sp.join(fixturesDir, 'change.txt');
      const watchPaths = [subdir, changeFile];
      const watcher = cwatch(watchPaths, options);
      const spy = await aspy(watcher, EV.ALL);

      await delay();
      watcher.unwatch(subdir);
      await write(dpath('subdir/add.txt'), time());
      await write(dpath('change.txt'), time());
      await waitFor([[spy, 1, [EV.CHANGE, changeFile]]]);

      await delay(300);
      ok(calledWith(spy, [EV.CHANGE, changeFile]));
      equal(calledWith(spy, [EV.ADD]), false);
    });
    it('should watch paths that were unwatched and added again with another spelling', async () => {
      const spy = createSpy();
      const watchPaths = [dpath('change.txt')];
      const watcher = cwatch(watchPaths, options);
      await waitForWatcher(watcher);
      await delay();
      watcher.unwatch(sp.relative(process.cwd(), dpath('change.txt')));
      await delay();
      watcher.on(EV.ALL, spy).add(dpath('change.txt'));

      await delay(100);
      await write(dpath('change.txt'), time());
      await waitFor([spy]);
      ok(calledWith(spy, [EV.CHANGE, dpath('change.txt')]));
    });
    it('should unwatch paths that are relative to options.cwd', async () => {
      options.cwd = currentDir;
      const watcher = cwatch('.', options);
      const spy = await aspy(watcher, EV.ALL);
      watcher.unwatch(['subdir', dpath('unlink.txt')]);

      await delay();
      await unlink(dpath('unlink.txt'));
      await write(dpath('subdir/add.txt'), time());
      await write(dpath('change.txt'), time());
      await waitFor([spy]);

      await delay(300);
      ok(calledWith(spy, [EV.CHANGE, 'change.txt']));
      equal(calledWith(spy, [EV.ADD]), false);
      equal(calledWith(spy, [EV.UNLINK]), false);
    });
  });
  describe('env variable option override', () => {
    describe('CHOKIDAR_USEPOLLING', () => {
      afterEach(() => {
        delete process.env.CHOKIDAR_USEPOLLING;
      });

      it('should make options.usePolling `true` when CHOKIDAR_USEPOLLING is set to true', async () => {
        options.usePolling = false;
        process.env.CHOKIDAR_USEPOLLING = 'true';
        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);
        equal(watcher.options.usePolling, true);
      });

      it('should make options.usePolling `true` when CHOKIDAR_USEPOLLING is set to 1', async () => {
        options.usePolling = false;
        process.env.CHOKIDAR_USEPOLLING = '1';

        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);
        equal(watcher.options.usePolling, true);
      });

      it('should make options.usePolling `false` when CHOKIDAR_USEPOLLING is set to false', async () => {
        options.usePolling = true;
        process.env.CHOKIDAR_USEPOLLING = 'false';

        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);
        equal(watcher.options.usePolling, false);
      });

      it('should make options.usePolling `false` when CHOKIDAR_USEPOLLING is set to 0', async () => {
        options.usePolling = true;
        process.env.CHOKIDAR_USEPOLLING = 'false';

        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);
        equal(watcher.options.usePolling, false);
      });

      it('should not attenuate options.usePolling when CHOKIDAR_USEPOLLING is set to an arbitrary value', async () => {
        options.usePolling = true;
        process.env.CHOKIDAR_USEPOLLING = 'foo';

        const watcher = cwatch(currentDir, options);
        await waitForWatcher(watcher);
        equal(watcher.options.usePolling, true);
      });
    });
    if (options && options.usePolling) {
      describe('CHOKIDAR_INTERVAL', () => {
        afterEach(() => {
          delete process.env.CHOKIDAR_INTERVAL;
        });
        it('should make polling intervals = CHOKIDAR_INTERVAL when it is set', async () => {
          options.interval = 100;
          process.env.CHOKIDAR_INTERVAL = '1500';

          const watcher = cwatch(currentDir, options);
          await waitForWatcher(watcher);
          equal(watcher.options.pollingInterval, 1500);
          equal(watcher.options.interval, 1500);
        });
      });
    }
  });
  describe('reproduction of bug in issue #1184', () => {
    it('should not emit unlink events when watching the filesystem root', async () => {
      // Stat-ing system files at a Windows drive root can fail with EBUSY; a
      // POSIX root has the same empty basename, so it covers the bug.
      if (isWindows) return true;
      options.depth = 0;
      options.ignoreInitial = true;
      const watcher = cwatch(sp.parse(process.cwd()).root, options);
      const spy = createSpy<[string, string], void>();
      watcher.on(EV.ALL, (event, path) => {
        if (event === EV.UNLINK || event === EV.UNLINK_DIR) spy(event, path);
      });
      await waitForWatcher(watcher);
      await delay(300);
      deepEqual(spy.calls, []);
    });
  });
  describe('reproduction of bug in issue #1040', () => {
    it('should detect change on symlink folders when consolidateThreshhold is reached', async () => {
      const CURR = sp.join(FIXTURES_PATH, testId.toString());
      const fixturesPathRel = sp.join(CURR, 'test-case-1040');
      const linkPath = sp.join(fixturesPathRel, 'symlinkFolder');
      const packagesPath = sp.join(fixturesPathRel, 'packages');
      await mkdir(fixturesPathRel, { recursive: true });
      await mkdir(linkPath);
      await mkdir(packagesPath);

      // Init chokidar
      const watcher = cwatch([]);

      // Add more than 10 folders to cap consolidateThreshhold
      for (let i = 0; i < 20; i += 1) {
        const folderPath = sp.join(packagesPath, `folder${i}`);
        await mkdir(folderPath);
        const filePath = sp.join(folderPath, `file${i}.js`);
        await write(sp.resolve(filePath), 'file content');
        const symlinkPath = sp.join(linkPath, `folder${i}`);
        await symlink(sp.resolve(folderPath), symlinkPath, isWindows ? 'dir' : undefined);
        watcher.add(sp.resolve(sp.join(symlinkPath, `file${i}.js`)));
      }

      // Wait to be sure that we have no other event than the update file
      await delay(300);

      const eventsWaiter = waitForEvents(watcher, 1);

      // Update a random generated file to fire an event
      const randomFilePath = sp.join(packagesPath, 'folder17', 'file17.js');
      await write(sp.resolve(randomFilePath), 'file content changer zeri ezhriez');

      // Wait chokidar watch
      await delay(300);

      const events = await eventsWaiter;

      equal(events.length, 1);
    });
  });
  describe('reproduction of bug in issue #1024', () => {
    it('should detect changes to folders, even if they were deleted before', async () => {
      const id = testId.toString();
      const absoluteWatchedDir = sp.join(FIXTURES_PATH, id, 'test');
      const relativeWatcherDir = sp.join(id, 'test');
      const watcher = cwatch(relativeWatcherDir, {
        persistent: true,
      });
      try {
        const eventsWaiter = waitForEvents(watcher, 5);
        const testSubDir = sp.join(absoluteWatchedDir, 'dir');
        const testSubDirFile = sp.join(absoluteWatchedDir, 'dir', 'file');

        // Command sequence from https://github.com/paulmillr/chokidar/issues/1042.
        await delay();
        await mkdir(absoluteWatchedDir);
        await mkdir(testSubDir);
        // The following delay is essential otherwise the call of mkdir and rm will be equalize
        await delay(300);
        await rmr(testSubDir);
        // The following delay is essential otherwise the call of rm and mkdir will be equalize
        await delay(300);
        await mkdir(testSubDir);
        await delay(300);
        await write(testSubDirFile, '');
        await delay(300);

        const events = await eventsWaiter;

        deepEqual(events, [
          `[ALL] addDir: ${sp.join(id, 'test')}`,
          `[ALL] addDir: ${sp.join(id, 'test', 'dir')}`,
          `[ALL] unlinkDir: ${sp.join(id, 'test', 'dir')}`,
          `[ALL] addDir: ${sp.join(id, 'test', 'dir')}`,
          `[ALL] add: ${sp.join(id, 'test', 'dir', 'file')}`,
        ]);
      } finally {
        watcher.close();
      }
    });

    it('should detect changes to symlink folders, even if they were deleted before', async () => {
      const id = testId.toString();
      const relativeWatcherDir = sp.join(id, 'test');
      const linkedRelativeWatcherDir = sp.join(id, 'test-link');
      await symlink(
        sp.resolve(relativeWatcherDir),
        linkedRelativeWatcherDir,
        isWindows ? 'dir' : undefined
      );
      await delay();
      const watcher = cwatch(linkedRelativeWatcherDir, {
        persistent: true,
      });
      try {
        const eventsWaiter = waitForEvents(watcher, 5);
        const testSubDir = sp.join(relativeWatcherDir, 'dir');
        const testSubDirFile = sp.join(relativeWatcherDir, 'dir', 'file');

        // Command sequence from https://github.com/paulmillr/chokidar/issues/1042.
        await delay();
        await mkdir(relativeWatcherDir);
        await mkdir(testSubDir);
        // The following delay is essential otherwise the call of mkdir and rm will be equalize
        await delay(300);
        await rmr(testSubDir);
        // The following delay is essential otherwise the call of rm and mkdir will be equalize
        await delay(300);
        await mkdir(testSubDir);
        await delay(300);
        await write(testSubDirFile, '');
        await delay(300);

        const events = await eventsWaiter;

        deepEqual(events, [
          `[ALL] addDir: ${sp.join(id, 'test-link')}`,
          `[ALL] addDir: ${sp.join(id, 'test-link', 'dir')}`,
          `[ALL] unlinkDir: ${sp.join(id, 'test-link', 'dir')}`,
          `[ALL] addDir: ${sp.join(id, 'test-link', 'dir')}`,
          `[ALL] add: ${sp.join(id, 'test-link', 'dir', 'file')}`,
        ]);
      } finally {
        watcher.close();
      }
    });
  });

  (!isMacos || nativeReportsWatchedDirRemoval ? it : it.skip)(
    'should close the fs.watch handle of a deleted watched directory',
    async () => {
      const id = testId.toString();
      const watchedDir = sp.join(FIXTURES_PATH, id, 'to-delete');
      await mkdir(watchedDir, { recursive: true });
      await write(sp.join(watchedDir, 'a.txt'), 'a');
      await delay();

      const watcher = new chokidar.FSWatcher(options);
      watcher.add(watchedDir);
      WATCHERS.push(watcher);

      await waitForWatcher(watcher);

      const closers = internals(watcher).closers;
      const dirClosers = () =>
        [...closers.entries()]
          .filter(([key]) => sp.resolve(key) === sp.resolve(watchedDir))
          .flatMap(([, entries]) => entries);
      const original = dirClosers();

      // Sanity check: the watched directory has a registered fs.watch closer.
      ok(original.length > 0, 'expected a closer to be registered for the watched directory');

      const unlinkDirSpy = createSpy<EmitArgs, void>(function unlinkDirSpy() {});
      watcher.on(EV.UNLINK_DIR, unlinkDirSpy);

      await rmr(watchedDir);
      await waitFor([[unlinkDirSpy, 1, [watchedDir]]]);

      // The closer must have been invoked and removed; otherwise the underlying
      // fs.watch handle is leaked and keeps firing events on the deleted path.
      // (The root may be re-armed with a new wait from its parent.)
      ok(
        !dirClosers().some((closer) => original.includes(closer)),
        'fs.watch handle of the deleted watched directory was leaked'
      );
    }
  );

  describe('close', () => {
    it('should reuse a live subscription when a directory is added repeatedly', async () => {
      const watcher = cwatch(currentDir, options);
      watcher.add(currentDir);
      await waitForWatcher(watcher);
      const key = internals(watcher).logicalKey(currentDir);
      equal(internals(watcher).closers.get(key)?.length, 1);

      watcher.add(currentDir);
      await delay(100);
      equal(internals(watcher).closers.get(key)?.length, 1);
    });

    it('should ignore further events on close', async () => {
      const spy = createSpy();
      const watcher = cwatch(currentDir, options);
      await waitForWatcher(watcher);

      watcher.on(EV.ALL, spy);
      await watcher.close();

      await write(dpath('add.txt'), time());
      await write(dpath('add.txt'), 'hello');
      await delay(300);
      await unlink(dpath('add.txt'));

      equal(spy.called, false);
    });
    it('should not ignore further events on close with existing watchers', async () => {
      const spy = createSpy();
      const watcher1 = cwatch(currentDir);
      const watcher2 = cwatch(currentDir);
      await Promise.all([waitForWatcher(watcher1), waitForWatcher(watcher2)]);

      // The EV_ADD event should be called on the second watcher even if the first watcher is closed
      watcher2.on(EV.ADD, spy);
      await watcher1.close();

      await write(dpath('add.txt'), 'hello');
      // Ensures EV_ADD is called. Immediately removing the file causes it to be skipped
      await delay(200);
      await unlink(dpath('add.txt'));

      ok(spy.calls.some((call) => call[0].includes('add.txt')));
    });
    it('should not prevent the process from exiting', async () => {
      function rmSlashes(str: string) {
        return str.replace(/\\/g, '\\\\');
      }
      const _dirname = fileURLToPath(new URL('.', imetaurl)); // Will contain trailing slash
      const chokidarPath = rmSlashes(pathToFileURL(sp.join(_dirname, 'index.js')).href);

      const scriptFile = dpath('script.js');
      const completionFile = dpath('child-closed.txt');
      const scriptContent = `
      import * as chokidar from "${chokidarPath}";
      import { writeFile } from "node:fs/promises";
      const watcher = chokidar.watch("${rmSlashes(scriptFile)}");
      await new Promise((resolve, reject) => {
        watcher.once("error", reject);
        watcher.once("ready", async () => {
          await watcher.close();
          await writeFile("${rmSlashes(completionFile)}", "closed");
          resolve();
        });
      });`;
      await write(scriptFile, scriptContent);
      await exec(`node ${scriptFile}`);
      equal(await read(completionFile, 'utf8'), 'closed');
    });
    it('should always return the same promise', async () => {
      const watcher = cwatch(currentDir, options);
      const closePromise = watcher.close();
      ok(closePromise instanceof Promise);
      equal(watcher.close(), closePromise);
      await closePromise;
    });
  });
}

const testHarness: TestHarness = {
  get currentDir() {
    return currentDir;
  },
  get testId() {
    return testId;
  },
  FIXTURES_PATH,
  WATCHERS,
  calledWith,
  canUseRecursiveWatch,
  createSpy,
  cwatch,
  delay,
  dpath,
  getCallsWith,
  mkdir,
  rmr,
  waitFor,
  waitForWatcher,
};

describe('chokidar', async () => {
  beforeEach(() => {
    testId++;
    currentDir = dpath('');
  });

  afterEach(async () => {
    const promises = WATCHERS.map((w) => w.close());
    await Promise.all(promises);
    await rmr(currentDir);
  });

  it('should expose public API methods', () => {
    ok(typeof chokidar.FSWatcher === 'function');
    ok(typeof chokidar.watch === 'function');
  });

  registerV6Tests(testHarness);

  if (!isIBMi) {
    describe('fs.watch (non-polling)', runTests.bind(this, { backend: 'native' }));
  }
  if (!isIBMi && canUseRecursiveWatch) {
    describe(
      'fs.watch (recursive preferred)',
      runTests.bind(this, { backend: 'native-recursive' })
    );
  }
  describe('owned polling', runTests.bind(this, { usePolling: true, interval: 10 }));
});

registerArchitectureTests(reportTestFailure);

async function main() {
  const initialPath = process.cwd();
  try {
    await rmr(FIXTURES_PATH);
    await mkdir(FIXTURES_PATH, { recursive: true });
  } catch (error) {}
  process.chdir(FIXTURES_PATH);

  // Create many directories before tests.
  // Creating them in `beforeEach` increases chance of random failures.
  const _filename = fileURLToPath(new URL('', imetaurl));
  const _content = await read(_filename, 'utf-8');
  const _only = _content.match(/\sit\.only\(/g);
  const itCount = (_only && _only.length) || _content.match(/\sit\(/g)?.length;
  const matrixCount = canUseRecursiveWatch ? 4 : 3;
  const testCount = (itCount ?? 0) * matrixCount;
  while (testId++ < testCount) {
    await mkdir(dpath(''));
    await write(dpath('change.txt'), 'b');
    await write(dpath('unlink.txt'), 'b');
  }
  testId = 0;
  await it.run(true);

  try {
    await rmr(FIXTURES_PATH);
  } catch (error) {
    console.error('test clean-up error', error);
  }
  process.chdir(initialPath);
}

function reportTestFailure(error: unknown): never {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const detail = error instanceof Error ? error.stack || error.message : String(error);
    const encoded = detail.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.error(`::error title=Watcher test failure::${encoded}`);
  }
  throw error;
}

main().catch(reportTestFailure);
