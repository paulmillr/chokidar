import { describe, it } from '@paulmillr/jsbt/test.js';
import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  watch as nativeWatch,
  realpathSync,
  rmSync,
  Stats,
  unlinkSync,
  unwatchFile,
  watchFile,
  type WatchListener,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  lstat,
  realpath,
  rename,
  symlink,
  unlink,
  utimes,
  writeFile as write,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import * as sp from 'node:path';
import type { EmitArgs, FSWatcherEventMap, Scheduler, SchedulerTimer } from './index.js';

import * as chokidar from './index.js';
import { ListedFileSnapshots } from './reconcile.js';
import {
  type BackendResourceKey,
  EVENTS as EV,
  type EventName,
  isIBMi,
  isLinux,
  isMacos,
  isWindows,
  logicalPathKey,
  systemScheduler,
} from './runtime.js';
import {
  backendTesting,
  inspectWatcher as internals,
  nativeReportsWatchedDirRemoval,
} from './testing.js';

type SpyFn<TArgs extends any[] = any[], TReturn = any> = ((...args: TArgs) => TReturn) & {
  readonly called: boolean;
  readonly callCount: number;
  calls: TArgs[];
  reset: () => void;
};

type Spy<TArgs extends any[] = any[], TReturn = any> = SpyFn<TArgs, TReturn>;

export interface TestHarness {
  readonly currentDir: string;
  readonly testId: number;
  FIXTURES_PATH: string;
  WATCHERS: chokidar.FSWatcher[];
  calledWith<TArgs extends unknown[], TReturn>(
    spy: Spy<TArgs, TReturn>,
    args: TArgs,
    strict?: boolean
  ): boolean;
  canUseRecursiveWatch: boolean;
  createSpy<TArgs extends any[] = any[], TReturn = any>(
    implementation?: (...args: TArgs) => TReturn
  ): Spy<TArgs, TReturn>;
  cwatch(
    path?: Parameters<typeof chokidar.watch>[0],
    opts?: chokidar.ChokidarOptions
  ): chokidar.FSWatcher;
  delay(delayTime?: number): Promise<void>;
  dpath(subPath: string): string;
  getCallsWith<TArgs extends unknown[], TReturn>(
    spy: Spy<TArgs, TReturn>,
    args: TArgs,
    strict?: boolean
  ): TArgs[];
  mkdir(dir: string, opts?: Record<string, unknown>): Promise<void>;
  rmr(dir: string): Promise<void>;
  waitFor(spies: Array<Spy | [spy: Spy, callCount: number, args?: unknown[]]>): Promise<void>;
  waitForWatcher(watcher: chokidar.FSWatcher): Promise<void>;
}

class VirtualTimer implements SchedulerTimer {
  active = true;
  referenced = true;
  scheduler: VirtualScheduler;
  callback: () => void;
  due: number;
  order: number;
  constructor(scheduler: VirtualScheduler, callback: () => void, due: number, order: number) {
    this.scheduler = scheduler;
    this.callback = callback;
    this.due = due;
    this.order = order;
  }

  ref(): this {
    this.referenced = true;
    return this;
  }

  unref(): this {
    this.referenced = false;
    return this;
  }
}

class VirtualScheduler implements Scheduler {
  currentTime = 0;
  nextOrder = 0;
  timers = new Set<VirtualTimer>();

  now(): number {
    return this.currentTime;
  }

  setTimeout(callback: () => void, delay: number): VirtualTimer {
    const timer = new VirtualTimer(
      this,
      callback,
      this.currentTime + Math.max(0, delay),
      this.nextOrder++
    );
    this.timers.add(timer);
    return timer;
  }

  clearTimeout(timer: SchedulerTimer | undefined): void {
    if (!(timer instanceof VirtualTimer) || timer.scheduler !== this) return;
    timer.active = false;
    this.timers.delete(timer);
  }

  advanceBy(duration: number): void {
    const target = this.currentTime + duration;
    while (true) {
      const next = [...this.timers]
        .filter((timer) => timer.active && timer.due <= target)
        .sort((left, right) => left.due - right.due || left.order - right.order)[0];
      if (!next) break;
      this.currentTime = next.due;
      next.active = false;
      this.timers.delete(next);
      next.callback();
    }
    this.currentTime = target;
  }

  get activeCount(): number {
    return this.timers.size;
  }

  get referencedCount(): number {
    return [...this.timers].filter((timer) => timer.referenced).length;
  }

  get nextDelay(): number | undefined {
    const due = Math.min(...[...this.timers].map((timer) => timer.due));
    return Number.isFinite(due) ? due - this.currentTime : undefined;
  }
}

function createFakeNativeWatcher(): ReturnType<typeof nativeWatch> {
  const resource = new EventEmitter() as ReturnType<typeof nativeWatch>;
  resource.close = () => {
    resource.emit('close');
  };
  resource.ref = () => resource;
  resource.unref = () => resource;
  return resource;
}

export function registerV6Tests(context: TestHarness): void {
  const {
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
  } = context;

  describe('configuration normalization', () => {
    it('should stop walking up when a missing path is its own parent', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const root = sp.parse(process.cwd()).root;
      const addCalls = await internals(watcher).walkMissingRoot(root);

      equal(addCalls, 1);
    });

    it('should use defaults for explicitly undefined options', () => {
      const watcher = new chokidar.FSWatcher({
        persistent: undefined,
        ignoreInitial: undefined,
        ignorePermissionErrors: undefined,
        pollingInterval: undefined,
        pollingBinaryInterval: undefined,
        interval: undefined,
        binaryInterval: undefined,
        followSymlinks: undefined,
        backend: undefined,
        usePolling: undefined,
        atomic: undefined,
      });
      WATCHERS.push(watcher);
      equal(watcher.options.persistent, true);
      equal(watcher.options.ignoreInitial, false);
      equal(watcher.options.ignorePermissionErrors, false);
      equal(watcher.options.pollingInterval, 100);
      equal(watcher.options.pollingBinaryInterval, 300);
      equal(watcher.options.interval, 100);
      equal(watcher.options.binaryInterval, 300);
      equal(watcher.options.followSymlinks, true);
      equal(watcher.options.backend, isIBMi ? 'polling' : 'auto');
      equal(watcher.options.usePolling, isIBMi);
      equal(
        watcher.options.backendStrategy,
        isIBMi
          ? 'polling'
          : isMacos || isWindows
            ? 'native-recursive-preferred'
            : 'native-per-directory'
      );
      equal(watcher.options.atomic, !isIBMi);
    });

    it('should normalize deprecated polling interval aliases with new-name precedence', () => {
      const legacy = new chokidar.FSWatcher({ interval: 25, binaryInterval: 75 });
      const preferred = new chokidar.FSWatcher({
        pollingInterval: 10,
        pollingBinaryInterval: 30,
        interval: 25,
        binaryInterval: 75,
      });
      WATCHERS.push(legacy, preferred);

      equal(legacy.options.pollingInterval, 25);
      equal(legacy.options.pollingBinaryInterval, 75);
      equal(legacy.options.interval, 25);
      equal(legacy.options.binaryInterval, 75);
      equal(preferred.options.pollingInterval, 10);
      equal(preferred.options.pollingBinaryInterval, 30);
      equal(preferred.options.interval, 10);
      equal(preferred.options.binaryInterval, 30);
    });

    it('should treat depth Infinity as an unbounded auto backend (#1452)', () => {
      const watcher = new chokidar.FSWatcher({ depth: Number.POSITIVE_INFINITY });
      WATCHERS.push(watcher);

      equal(watcher.options.depth, undefined);
      equal(watcher.options.backend, isIBMi ? 'polling' : 'auto');
      equal(
        watcher.options.backendStrategy,
        isIBMi
          ? 'polling'
          : isMacos || isWindows
            ? 'native-recursive-preferred'
            : 'native-per-directory'
      );
    });

    it('should default atomic based on the final polling selection', async () => {
      if (isIBMi) return true;
      const previous = process.env.CHOKIDAR_USEPOLLING;
      delete process.env.CHOKIDAR_USEPOLLING;
      try {
        const autoWatcher = new chokidar.FSWatcher({ usePolling: false });
        const perDirectoryWatcher = new chokidar.FSWatcher({ backend: 'native' });
        const backendPollingWatcher = new chokidar.FSWatcher({
          backend: 'polling',
          usePolling: false,
        });
        const pollingWatcher = new chokidar.FSWatcher({ usePolling: true });
        const explicitWatcher = new chokidar.FSWatcher({ usePolling: true, atomic: true });
        const recursiveWatcher = new chokidar.FSWatcher({ backend: 'native-recursive' });
        const depthLimitedRecursiveWatcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          depth: 1,
        });
        const pollingRecursiveWatcher = new chokidar.FSWatcher({
          usePolling: true,
          backend: 'native-recursive',
        });
        WATCHERS.push(
          autoWatcher,
          perDirectoryWatcher,
          backendPollingWatcher,
          pollingWatcher,
          explicitWatcher,
          recursiveWatcher,
          depthLimitedRecursiveWatcher,
          pollingRecursiveWatcher
        );

        equal(autoWatcher.options.atomic, true);
        equal(autoWatcher.options.backend, 'auto');
        equal(
          autoWatcher.options.backendStrategy,
          isMacos || isWindows ? 'native-recursive-preferred' : 'native-per-directory'
        );
        equal(perDirectoryWatcher.options.backendStrategy, 'native-per-directory');
        equal(backendPollingWatcher.options.usePolling, true);
        equal(backendPollingWatcher.options.atomic, false);
        equal(pollingWatcher.options.atomic, false);
        equal(pollingWatcher.options.backend, 'polling');
        equal(explicitWatcher.options.atomic, true);
        equal(recursiveWatcher.options.backendStrategy, 'native-recursive-preferred');
        equal(depthLimitedRecursiveWatcher.options.backendStrategy, 'native-per-directory');
        equal(pollingRecursiveWatcher.options.backendStrategy, 'polling');
      } finally {
        if (previous === undefined) delete process.env.CHOKIDAR_USEPOLLING;
        else process.env.CHOKIDAR_USEPOLLING = previous;
      }
    });

    it('should validate timing and depth options', () => {
      const invalid: chokidar.ChokidarOptions[] = [
        { backend: 'invalid' as never },
        { backend: 'polling', pollingInterval: 0 },
        { backend: 'polling', pollingBinaryInterval: Number.POSITIVE_INFINITY },
        { backend: 'polling', interval: 0 },
        { backend: 'polling', binaryInterval: Number.POSITIVE_INFINITY },
        { atomic: -1 },
        { atomic: Number.NaN },
        { atomic: 'invalid' as never },
        { depth: -1 },
        { depth: 1.5 },
        { awaitWriteFinish: { pollInterval: 0 } },
        { awaitWriteFinish: { stabilityThreshold: -1 } },
      ];
      invalid.forEach((options) => {
        throws(() => new chokidar.FSWatcher(options), /must be/);
      });

      const watcher = new chokidar.FSWatcher({ atomic: 0, depth: 0 });
      WATCHERS.push(watcher);
      equal(watcher.options.atomic, 0);
      equal(watcher.options.depth, 0);
    });

    it('should default unusable polling intervals off the polling backend (#1497)', () => {
      if (isIBMi) return true;
      const previous = process.env.CHOKIDAR_USEPOLLING;
      delete process.env.CHOKIDAR_USEPOLLING;
      try {
        const native = new chokidar.FSWatcher({
          backend: 'native',
          pollingInterval: 0,
          pollingBinaryInterval: Number.NaN,
        });
        const auto = new chokidar.FSWatcher({ interval: 0, binaryInterval: -1 });
        WATCHERS.push(native, auto);

        for (const watcher of [native, auto]) {
          equal(watcher.options.pollingInterval, 100);
          equal(watcher.options.pollingBinaryInterval, 300);
          equal(watcher.options.interval, 100);
          equal(watcher.options.binaryInterval, 300);
        }
      } finally {
        if (previous === undefined) delete process.env.CHOKIDAR_USEPOLLING;
        else process.env.CHOKIDAR_USEPOLLING = previous;
      }
    });

    it('should reject an invalid CHOKIDAR_INTERVAL override', () => {
      const previous = process.env.CHOKIDAR_INTERVAL;
      process.env.CHOKIDAR_INTERVAL = 'not-a-number';
      try {
        throws(() => new chokidar.FSWatcher({ backend: 'polling' }), /pollingInterval must be/);
      } finally {
        if (previous === undefined) delete process.env.CHOKIDAR_INTERVAL;
        else process.env.CHOKIDAR_INTERVAL = previous;
      }
    });

    it('should own immutable option containers without freezing caller data', () => {
      const ignored: chokidar.Matcher[] = ['first'];
      const awaitWriteFinish = { pollInterval: 25, stabilityThreshold: 50 };
      const watcher = new chokidar.FSWatcher({ ignored, awaitWriteFinish });
      WATCHERS.push(watcher);

      ignored.push('second');
      awaitWriteFinish.pollInterval = 1;
      equal(watcher.options.ignored.length, 1);
      equal((watcher.options.awaitWriteFinish as chokidar.AWF).pollInterval, 25);
      ok(Object.isFrozen(watcher.options.ignored));
      ok(Object.isFrozen(watcher.options.awaitWriteFinish));
      equal(Object.isFrozen(ignored), false);
      equal(Object.isFrozen(awaitWriteFinish), false);

      const ownedMatcherPath = sp.join(context.currentDir, 'owned-matcher');
      const mutatedMatcherPath = sp.join(context.currentDir, 'caller-mutated');
      const matcher = { path: ownedMatcherPath, recursive: true };
      const matcherWatcher = new chokidar.FSWatcher({ ignored: matcher });
      WATCHERS.push(matcherWatcher);
      matcher.path = mutatedMatcherPath;
      equal(internals(matcherWatcher).isIgnored(sp.join(ownedMatcherPath, 'child.txt')), true);
      equal(internals(matcherWatcher).isIgnored(sp.join(mutatedMatcherPath, 'child.txt')), false);
      ok(Object.isFrozen(matcherWatcher.options.ignored[0]));
      equal(Object.isFrozen(matcher), false);
    });

    it('should clone global and sticky regex matchers', () => {
      const matcher = /.*ignored\.txt$/gy;
      matcher.lastIndex = 3;
      Object.freeze(matcher);
      const watcher = new chokidar.FSWatcher({ ignored: matcher });
      WATCHERS.push(watcher);

      equal(internals(watcher).isIgnored('/tmp/ignored.txt'), true);
      equal(internals(watcher).isIgnored('/tmp/ignored.txt'), true);
      equal(matcher.lastIndex, 3);
    });

    it('should treat a legal child with a dot-dot prefix as inside its parent', () => {
      const root = sp.resolve('/watched-root');
      const watcher = new chokidar.FSWatcher({
        ignored: { path: root, recursive: true },
      });
      WATCHERS.push(watcher);

      equal(internals(watcher).isIgnored(sp.join(root, '..legal-child')), true);
      equal(internals(watcher).isIgnored(sp.resolve(root, '..', 'outside')), false);
    });

    it('should match canonical symlink targets and descendants for string path ignores', async () => {
      const secretDir = dpath('secret');
      const nestedDir = sp.join(secretDir, 'nested');
      const secretFile = sp.join(secretDir, 'key.txt');
      const publicDir = dpath('public');
      const dirLink = sp.join(publicDir, 'dir-link');
      const nestedLink = sp.join(publicDir, 'nested-link');
      const fileLink = sp.join(publicDir, 'file-link');
      await mkdir(nestedDir, { recursive: true });
      await mkdir(publicDir, { recursive: true });
      await write(secretFile, 'secret');
      await symlink(secretDir, dirLink, isWindows ? 'junction' : 'dir');
      await symlink(nestedDir, nestedLink, isWindows ? 'junction' : 'dir');
      if (!isWindows) await symlink(secretFile, fileLink);

      const trailingSlashWatcher = new chokidar.FSWatcher({
        ignored: `${secretDir}${sp.sep}`,
      });
      const unfollowedWatcher = new chokidar.FSWatcher({
        ignored: secretDir,
        followSymlinks: false,
      });
      WATCHERS.push(trailingSlashWatcher, unfollowedWatcher);

      const linkStats = await lstat(dirLink);
      equal(internals(trailingSlashWatcher).isIgnored(secretDir), true);
      equal(internals(trailingSlashWatcher).isIgnored(secretFile), true);
      equal(internals(trailingSlashWatcher).isIgnored(dirLink), true);
      equal(internals(trailingSlashWatcher).isIgnored(dirLink, linkStats), true);
      equal(internals(trailingSlashWatcher).isIgnored(sp.join(dirLink, 'key.txt')), true);
      equal(internals(trailingSlashWatcher).isIgnored(nestedLink), true);
      if (!isWindows) {
        equal(internals(trailingSlashWatcher).isIgnored(fileLink, await lstat(fileLink)), true);
        equal(internals(unfollowedWatcher).isIgnored(dirLink, linkStats), false);
      }
      equal(internals(trailingSlashWatcher).isIgnored(dpath('secret-sibling')), false);
    });

    it('should not bypass ignored paths via stale missing-directory cache when a symlink is created', async () => {
      const secretDir = dpath('missing-cache-secret');
      const secretFile = sp.join(secretDir, 'key.txt');
      const publicDir = dpath('missing-cache-public');
      const dirLink = sp.join(publicDir, 'link');
      const linkedFile = sp.join(dirLink, 'key.txt');
      await mkdir(secretDir, { recursive: true });
      await mkdir(publicDir, { recursive: true });
      await write(secretFile, 'secret');

      // Direct isIgnored check: query while link does not exist, then create symlink and pass file stats.
      const fileIgnoreWatcher = new chokidar.FSWatcher({ ignored: secretFile });
      WATCHERS.push(fileIgnoreWatcher);
      equal(internals(fileIgnoreWatcher).isIgnored(linkedFile), false);
      await symlink(secretDir, dirLink, isWindows ? 'junction' : 'dir');
      equal(internals(fileIgnoreWatcher).isIgnored(linkedFile, await lstat(linkedFile)), true);

      // Live watcher: watch a missing path whose ancestor becomes a symlink to an ignored directory.
      const liveLink = sp.join(publicDir, 'live-link');
      const liveTarget = sp.join(liveLink, 'key.txt');
      const liveWatcher = cwatch(liveTarget, { ignored: secretDir, ignoreInitial: true });
      const events: Array<[EventName, string]> = [];
      liveWatcher.on(EV.ALL, (event, path) => events.push([event, path]));
      await waitForWatcher(liveWatcher);

      await symlink(secretDir, liveLink, isWindows ? 'junction' : 'dir');
      await delay(250);
      equal(
        events.some(([event]) => event === EV.ADD || event === EV.ADD_DIR),
        false
      );
      equal(internals(liveWatcher).watched.has(logicalPathKey(liveLink)), false);
    });

    it('should refresh ignored paths on both sides of a symlink change', async () => {
      const safe = dpath('safe');
      const secret = dpath('secret');
      const link = dpath('link');
      const file = sp.join(link, 'file');
      const type = isWindows ? 'junction' : 'dir';
      await mkdir(safe, { recursive: true });
      await mkdir(secret);
      await write(sp.join(safe, 'file'), 'safe');
      await write(sp.join(secret, 'file'), 'private');
      await symlink(safe, link, type);
      const watcher = new chokidar.FSWatcher({ ignored: secret });
      const alias = new chokidar.FSWatcher({ ignored: { path: file } });
      WATCHERS.push(watcher, alias);
      const byTarget = internals(watcher);
      const byAlias = internals(alias);
      equal(byTarget.isIgnored(file, await lstat(file)), false);
      equal(byAlias.isIgnored(sp.join(safe, 'file')), true);

      await rmr(link);
      await symlink(secret, link, type);
      equal(byTarget.isIgnored(file, await lstat(file)), true);
      equal(byAlias.isIgnored(sp.join(secret, 'file')), true);
      equal(byAlias.isIgnored(sp.join(safe, 'file')), false);
      await unlink(file);
      equal(byTarget.isIgnored(file), true);
    });

    it('should invalidate cached directory realpaths when a chained symlink is retargeted', async () => {
      const safeDir = dpath('chain-safe');
      const secretDir = dpath('chain-secret');
      const externalDir = dpath('chain-external');
      const publicDir = dpath('chain-public');
      const safeFile = sp.join(safeDir, 'key.txt');
      const secretFile = sp.join(secretDir, 'key.txt');
      const externalPtr = sp.join(externalDir, 'ptr');
      const publicLink = sp.join(publicDir, 'link');
      const linkedFile = sp.join(publicLink, 'key.txt');
      await mkdir(safeDir, { recursive: true });
      await mkdir(secretDir, { recursive: true });
      await mkdir(externalDir, { recursive: true });
      await mkdir(publicDir, { recursive: true });
      await write(safeFile, 'safe');
      await write(secretFile, 'secret-payload');
      await symlink(safeDir, externalPtr, isWindows ? 'junction' : 'dir');
      await symlink(externalPtr, publicLink, isWindows ? 'junction' : 'dir');

      const watcher = cwatch(publicDir, {
        usePolling: true,
        pollingInterval: 20,
        ignored: secretFile,
      });
      const events: Array<[EventName, string]> = [];
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, (event, path) => {
        events.push([event, path]);
        allSpy(event, path);
      });
      await waitForWatcher(watcher);
      ok(events.some(([event, path]) => event === EV.ADD && path === linkedFile));

      events.length = 0;
      await rmr(externalPtr);
      await symlink(secretDir, externalPtr, isWindows ? 'junction' : 'dir');
      if (isWindows) await delay(50);
      await write(sp.join(secretDir, 'other.txt'), 'trigger-dir-mtime');
      await waitFor([[allSpy, 1, [EV.ADD, sp.join(publicLink, 'other.txt')]]]);
      await delay(100);

      // Rescan must re-resolve publicLink -> externalPtr -> secretDir and drop the now-ignored file.
      equal(internals(watcher).isIgnored(linkedFile, await lstat(linkedFile)), true);
      equal(
        events.some(([event, path]) => event === EV.CHANGE && path === linkedFile),
        false
      );
      ok(
        events.some(
          ([event, path]) => event === EV.ADD && path === sp.join(publicLink, 'other.txt')
        )
      );
    });

    if (!isWindows) {
      it('should preserve literal backslashes in POSIX entry names and ignore checks', async () => {
        const name = '.\\sibling';
        const root = dpath('root');
        await mkdir(sp.join(root, name), { recursive: true });
        await mkdir(sp.join(root, 'sibling'));
        await write(sp.join(root, name, 'allowed'), 'allowed');
        await write(sp.join(root, 'sibling', 'private'), 'private');
        const cwd = process.cwd();
        process.chdir(root);
        try {
          const watcher = cwatch('./', { ignored: 'sibling', backend: 'native' });
          const added = createSpy<EmitArgs, void>();
          watcher.on(EV.ADD, added);
          await waitForWatcher(watcher);
          deepEqual(
            added.calls.map(([path]) => path),
            [sp.join(name, 'allowed')]
          );
          await watcher.close();
        } finally {
          process.chdir(cwd);
        }
      });

      it('should keep unfollowed link observations separate from target polling', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const target = dpath('target');
        const link = dpath('link');
        await write(target, 'initial');
        await symlink(target, link);
        const options = { backend: 'polling', pollingInterval: 15, ignoreInitial: true } as const;
        const followed = cwatch(link, options);
        const unfollowed = cwatch(link, { ...options, followSymlinks: false });
        const changed = createSpy<EmitArgs, void>();
        const linkChanged = createSpy<EmitArgs, void>();
        followed.on(EV.CHANGE, changed);
        unfollowed.on(EV.CHANGE, linkChanged);
        await Promise.all([waitForWatcher(followed), waitForWatcher(unfollowed)]);
        await write(target, 'target changed');
        await waitFor([changed]);
        await delay(100);
        equal(linkChanged.callCount, 0);
      });

      it('should recheck ignored targets after waiting for a write', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const file = dpath('pending');
        const secret = dpath('secret');
        await write(file, 'initial');
        await write(secret, 'private');
        const scheduler = new VirtualScheduler();
        const watcher = new chokidar.FSWatcher(
          {
            ignored: secret,
            cwd: context.currentDir,
            awaitWriteFinish: { pollInterval: 10, stabilityThreshold: 10 },
          },
          scheduler
        );
        WATCHERS.push(watcher);
        const state = internals(watcher);
        state.readyEmitted = true;
        const added = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, added);
        await state.emitEvent(EV.ADD, file, await lstat(file));
        await unlink(file);
        await symlink(secret, file);
        scheduler.advanceBy(10);
        await state.drainTasks();
        equal(state.pendingWrites.size, 0);
        equal(added.callCount, 0);
      });

      it('should stop polling a followed file symlink once retargeted to an ignored file', async () => {
        const safeDir = dpath('poll-link-safe');
        const secretDir = dpath('poll-link-secret');
        const safeFile = sp.join(safeDir, 'ok.txt');
        const secretFile = sp.join(secretDir, 'key.txt');
        const fileLink = dpath('poll-file-link');
        await mkdir(safeDir, { recursive: true });
        await mkdir(secretDir, { recursive: true });
        await write(safeFile, 'ok');
        await write(secretFile, 'secret-initial');
        await symlink(safeFile, fileLink);

        const watcher = cwatch(fileLink, {
          usePolling: true,
          pollingInterval: 20,
          ignored: secretDir,
          ignoreInitial: true,
        });
        const changed = createSpy<EmitArgs, void>();
        const raw = createSpy<FSWatcherEventMap['raw'], void>();
        watcher.on(EV.CHANGE, changed).on(EV.RAW, raw);
        await waitForWatcher(watcher);

        // Retarget the symlink to an ignored file and modify the ignored file.
        const tempLink = dpath('poll-file-link-tmp');
        await symlink(secretFile, tempLink);
        await rename(tempLink, fileLink);
        await delay(150);
        await write(secretFile, 'secret-updated-longer');
        await delay(250);

        equal(changed.called, false);
        equal(raw.called, false);
        equal(internals(watcher).closers.has(logicalPathKey(fileLink)), false);

        // Also ensure handleFile does not emit add for a followed symlink when passed target stat().
        const addWatcher = new chokidar.FSWatcher({ ignored: secretDir });
        WATCHERS.push(addWatcher);
        const added = createSpy<EmitArgs, void>();
        addWatcher.on(EV.ADD, added);
        internals(addWatcher).symlinkPaths.set(logicalPathKey(fileLink), secretFile);
        internals(addWatcher).handler.handleFile(fileLink, await lstat(secretFile), false, false);
        await internals(addWatcher).drainTasks();
        equal(added.called, false);
      });
    }
  });

  describe('platform regressions', () => {
    for (const usePolling of [false, true]) {
      for (const direct of [false, true]) {
        it(`should follow a file that becomes a directory (polling: ${usePolling}, direct: ${direct})`, async () => {
          const root = sp.join(context.currentDir, 'file-to-directory');
          const item = sp.join(root, 'item');
          const child = sp.join(item, 'child.txt');
          await mkdir(root, { recursive: true });
          await write(item, 'file');
          const watcher = cwatch(direct ? item : root, {
            usePolling,
            pollingInterval: 10,
            atomic: true,
            ignoreInitial: true,
          });
          await waitForWatcher(watcher);
          const events: string[] = [];
          watcher.on(EV.ALL, (event, path) => events.push(`${event}:${sp.relative(root, path)}`));
          const added = createSpy<EmitArgs, void>();
          const changed = createSpy<EmitArgs, void>();
          watcher.on(EV.ADD, added).on(EV.CHANGE, changed);
          await delay(100);

          unlinkSync(item);
          mkdirSync(item);
          writeFileSync(child, 'one');
          await waitFor([added]);
          await delay(200);
          ok(calledWith(added, [child]));
          ok(events.includes('unlink:item'));
          ok(events.indexOf('unlink:item') < events.indexOf('addDir:item'));
          if (direct) {
            equal(internals(watcher).closers.get(logicalPathKey(item))?.length, 1);
          }

          changed.reset();
          await write(child, 'one and two');
          await waitFor([changed]);
          ok(calledWith(changed, [child]));
        });
      }
    }

    it('should reject nested native callbacks through unfollowed directory links', async () => {
      const root = dpath('watched');
      const target = dpath('outside');
      await mkdir(root, { recursive: true });
      await mkdir(target);
      await write(sp.join(target, 'private'), 'private');
      await symlink(target, sp.join(root, 'link'), isWindows ? 'junction' : 'dir');
      const watcher = new chokidar.FSWatcher({
        backend: 'native-recursive',
        followSymlinks: false,
      });
      WATCHERS.push(watcher);
      const state = internals(watcher);
      const helper = state.createHelper(root);
      helper.recursiveRoot = root;
      const added = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, added);
      await state.handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: sp.resolve(root) as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.join('link', 'private'),
        sequence: 1,
        observedAt: Date.now(),
      });
      equal(added.callCount, 0);
      equal(state.watched.has(logicalPathKey(sp.join(root, 'link'))), false);
    });

    it('should replace a tracked file when a nested descendant arrives first', async () => {
      const root = sp.join(context.currentDir, 'file-to-nested-dir');
      const item = sp.join(root, 'a');
      const nested = sp.join(item, 'b', 'c.txt');
      await mkdir(root, { recursive: true });
      await write(item, 'file');
      const watcher = new chokidar.FSWatcher({
        backend: 'native-recursive',
        ignoreInitial: true,
        atomic: false,
      });
      WATCHERS.push(watcher);
      internals(watcher).directoryEntry(root).add('a');
      const events: string[] = [];
      watcher.on(EV.ALL, (event, path) => events.push(`${event}:${sp.relative(root, path)}`));

      unlinkSync(item);
      await mkdir(sp.dirname(nested), { recursive: true });
      await write(nested, 'deep');
      const helper = internals(watcher).createHelper(root);
      helper.recursiveRoot = root;
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: sp.resolve(root) as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.join('a', 'b', 'c.txt'),
        sequence: 1,
        observedAt: Date.now(),
      });
      await internals(watcher).drainTasks();

      deepEqual(events, [
        'unlink:a',
        'addDir:a',
        `addDir:${sp.join('a', 'b')}`,
        `add:${sp.join('a', 'b', 'c.txt')}`,
      ]);
    });

    if (!isWindows) {
      it('should preserve depth and symlink ancestry when a polled symlink target becomes a directory', async () => {
        const root = sp.join(context.currentDir, 'symlink-replaced-bounds');
        const sub = sp.join(root, 'sub');
        const ext = sp.join(context.currentDir, 'symlink-replaced-ext');
        const extTarget = sp.join(ext, 'target');
        const link = sp.join(sub, 'link');
        await mkdir(sub, { recursive: true });
        await mkdir(ext, { recursive: true });
        await write(extTarget, 'file');
        await symlink(extTarget, link);

        // Depth limit check: depth: 1 allows watching root (0) and sub (1) and seeing link (2),
        // so when link becomes a directory at depth 2, its children must not be descended into.
        const depthWatcher = cwatch(root, {
          usePolling: true,
          pollingInterval: 20,
          depth: 1,
          ignoreInitial: true,
        });
        const depthEvents: Array<[EventName, string]> = [];
        depthWatcher.on(EV.ALL, (event, path) => depthEvents.push([event, path]));
        await waitForWatcher(depthWatcher);

        unlinkSync(extTarget);
        mkdirSync(extTarget);
        writeFileSync(sp.join(extTarget, 'too-deep.txt'), 'deep');
        await delay(300);

        ok(depthEvents.some(([event, path]) => event === EV.ADD_DIR && path === link));
        equal(
          depthEvents.some(
            ([event, path]) => event === EV.ADD && path === sp.join(link, 'too-deep.txt')
          ),
          false
        );

        // Ancestor cycle check: replacing the external file target with a symlink to root
        // must not re-traverse root's contents beneath link.
        const cycleRoot = sp.join(context.currentDir, 'symlink-replaced-cycle');
        const cycleExt = sp.join(context.currentDir, 'symlink-replaced-cycle-ext');
        const cycleTarget = sp.join(cycleExt, 'target');
        const cycleLink = sp.join(cycleRoot, 'link');
        const siblingFile = sp.join(cycleRoot, 'sibling.txt');
        await mkdir(cycleRoot, { recursive: true });
        await mkdir(cycleExt, { recursive: true });
        await write(siblingFile, 'sibling');
        await write(cycleTarget, 'file');
        await symlink(cycleTarget, cycleLink);

        const cycleWatcher = cwatch(cycleRoot, {
          usePolling: true,
          pollingInterval: 20,
          ignoreInitial: true,
        });
        const cycleEvents: Array<[EventName, string]> = [];
        cycleWatcher.on(EV.ALL, (event, path) => cycleEvents.push([event, path]));
        await waitForWatcher(cycleWatcher);

        unlinkSync(cycleTarget);
        await symlink(cycleRoot, cycleTarget);
        await delay(300);

        ok(cycleEvents.some(([event, path]) => event === EV.ADD_DIR && path === cycleLink));
        equal(
          cycleEvents.some(
            ([event, path]) => event === EV.ADD && path === sp.join(cycleLink, 'sibling.txt')
          ),
          false
        );
      });

      it('should not loop when an unfollowed link to a directory replaces a polled file', async () => {
        const root = sp.join(context.currentDir, 'file-to-link');
        const target = sp.join(context.currentDir, 'file-to-link-target');
        const item = sp.join(root, 'item');
        await mkdir(root, { recursive: true });
        await mkdir(target, { recursive: true });
        await write(item, 'file');
        const watcher = cwatch(item, {
          usePolling: true,
          pollingInterval: 10,
          followSymlinks: false,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        const events: string[] = [];
        watcher.on(EV.ALL, (event) => events.push(event));

        unlinkSync(item);
        await symlink(target, item);
        await delay(500);
        ok(events.length > 0);
        ok(events.every((event) => event === EV.CHANGE));
        const settled = events.length;
        await delay(500);
        equal(events.length, settled);
      });
    }

    it('should allow renaming a watched directory containing a subdirectory (#1380)', async () => {
      const source = dpath('nested-rename');
      const child = sp.join(source, 'subfolder', 'file.txt');
      const destination = dpath('nested-renamed');
      const renamedChild = sp.join(destination, 'subfolder', 'file.txt');
      await mkdir(sp.dirname(child), { recursive: true });
      await write(child, 'nested');

      const watcher = cwatch(context.currentDir, { ignoreInitial: true });
      await waitForWatcher(watcher);
      equal(
        watcher.options.backendStrategy,
        isIBMi
          ? 'polling'
          : isMacos || isWindows
            ? 'native-recursive-preferred'
            : 'native-per-directory'
      );
      await delay(100);

      await rename(source, destination);
      equal((await lstat(renamedChild)).isFile(), true);
    });

    for (const usePolling of [false, true]) {
      it(`should report removed directories relative to a relative watch path (polling: ${usePolling})`, async () => {
        const root = sp.join(context.currentDir, 'relative-removal');
        const replaced = sp.join(root, 'replaced');
        await mkdir(replaced, { recursive: true });
        await write(sp.join(replaced, 'child.txt'), 'a');

        const watchPath = sp.relative(process.cwd(), root);
        const expectedReplaced = sp.join(watchPath, 'replaced');
        const watcher = cwatch(watchPath, { usePolling, pollingInterval: 30, ignoreInitial: true });
        const paths: string[] = [];
        const unlinkDirSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ALL, (_event, path) => paths.push(path)).on(EV.UNLINK_DIR, unlinkDirSpy);
        await waitForWatcher(watcher);

        rmSync(replaced, { recursive: true });
        writeFileSync(replaced, 'b');
        await waitFor([[unlinkDirSpy, 1, [expectedReplaced]]]);
        await delay(100);

        ok(paths.includes(expectedReplaced));
        deepEqual(
          paths.filter((path) => sp.isAbsolute(path)),
          []
        );
      });
    }

    it('should hand listeners number Stats for scanned entries (#1498)', async () => {
      const root = dpath('number-stats');
      await mkdir(sp.join(root, 'subdir'), { recursive: true });
      await write(sp.join(root, 'file.txt'), 'scanned');
      await write(sp.join(root, 'subdir', 'nested.txt'), 'scanned');

      for (const backend of ['native', 'polling'] as const) {
        const watcher = cwatch(root, { alwaysStat: true, backend });
        const spy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, spy);
        await waitForWatcher(watcher);
        await watcher.close();

        const scanned = spy.calls.filter(([event]) => event === EV.ADD || event === EV.ADD_DIR);
        equal(scanned.length, 4, backend);
        for (const [event, path, stats] of scanned) {
          ok(stats instanceof Stats, `${backend} ${event} ${path}`);
          equal(typeof stats.ino, 'number', `${backend} ${event} ${path}`);
          equal(typeof stats.size, 'number', `${backend} ${event} ${path}`);
        }
      }
    });

    it('should convert BigIntStats to number Stats with lazy Date getters (#1498)', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('bigint-stats.txt');
      await write(filePath, 'bigint');
      const expected = await lstat(filePath);
      const bigStats = await lstat(filePath, { bigint: true });
      const watcher = new chokidar.FSWatcher({ atomic: false });
      WATCHERS.push(watcher);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, spy);

      await internals(watcher).emitEvent(EV.ADD, filePath, bigStats as unknown as Stats);

      equal(spy.callCount, 1);
      const stats = spy.calls[0][1]!;
      ok(stats instanceof Stats);
      ok(stats.isFile());
      deepEqual(Object.keys(stats), Object.keys(expected));
      equal(JSON.stringify(stats), JSON.stringify(expected));
      equal(stats.ino, expected.ino);
      equal(stats.size, expected.size);
      equal(stats.mode, expected.mode);
      for (const field of ['atime', 'mtime', 'ctime', 'birthtime'] as const) {
        equal(stats[`${field}Ms`], expected[`${field}Ms`], field);
        equal(stats[field].getTime(), expected[field].getTime(), field);
      }
    });

    it('should retain exact target fallbacks for explicitly watched macOS files', async () => {
      if (!isMacos) return true;
      const target = dpath('macos-followed-target.txt');
      const link = dpath('macos-followed-link.txt');
      await write(target, 'initial');
      await symlink(target, link);
      for (const [watchedPath, resourcePath] of [
        [target, sp.resolve(target)],
        [link, await realpath(target)],
      ]) {
        const watcher = cwatch(watchedPath, { backend: 'native-recursive', atomic: false });
        const errorSpy = createSpy<[unknown], void>();
        watcher.on(EV.ERROR, errorSpy);
        await waitForWatcher(watcher);

        const failure = Object.assign(new Error('simulated exact-target failure'), { code: 'EIO' });
        equal(await backendTesting.failNativeWatch(resourcePath, failure), true);
        await waitFor([[errorSpy, 1, [failure]]]);
      }
    });

    it('should not open exact target fallbacks for macOS sockets (#1391)', async () => {
      if (!isMacos) return true;
      const socketPath = dpath('exact-fallback.sock');
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const opened: string[] = [];
      backendTesting.setNativeWatchFactory((path, options, listener) => {
        opened.push(path);
        return nativeWatch(path, options, listener);
      });
      try {
        const watcher = cwatch(socketPath, { backend: 'native' });
        const errorSpy = createSpy<[unknown], void>();
        watcher.on(EV.ERROR, errorSpy);
        await waitForWatcher(watcher);
        await watcher.close();
        deepEqual(errorSpy.calls, []);
        deepEqual(opened, [sp.dirname(sp.resolve(socketPath))]);
      } finally {
        backendTesting.setNativeWatchFactory();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('lifecycle and policy ownership', () => {
    it('should route rejected add work to the watcher error event (#1378)', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const failure = Object.assign(new Error('watch limit reached'), { code: 'ENOSPC' });
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ERROR, errorSpy);
      internals(watcher).handler.addRoot = async () => {
        throw failure;
      };

      equal(watcher.add(dpath('rejected-add')), watcher);
      await waitFor([[errorSpy, 1, [failure]]]);
      equal(errorSpy.callCount, 1);
      equal(errorSpy.calls[0][0], failure);
      await internals(watcher).drainTasks();
    });

    it('should replay distinct rapid changes but collapse duplicate observations', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('change-observations.txt');
      await write(filePath, 'first');
      const firstStats = await lstat(filePath);
      const scheduler = new VirtualScheduler();

      const duplicateWatcher = new chokidar.FSWatcher({ atomic: false }, scheduler);
      WATCHERS.push(duplicateWatcher);
      const duplicateSpy = createSpy<EmitArgs, void>();
      duplicateWatcher.on(EV.CHANGE, duplicateSpy);
      await internals(duplicateWatcher).emitEvent(EV.CHANGE, filePath, firstStats);
      await internals(duplicateWatcher).emitEvent(EV.CHANGE, filePath, firstStats);
      scheduler.advanceBy(50);
      equal(duplicateSpy.callCount, 1);

      const distinctWatcher = new chokidar.FSWatcher({ atomic: false }, scheduler);
      WATCHERS.push(distinctWatcher);
      const distinctSpy = createSpy<EmitArgs, void>();
      distinctWatcher.on(EV.CHANGE, distinctSpy);
      await internals(distinctWatcher).emitEvent(EV.CHANGE, filePath, firstStats);
      await write(filePath, 'second-with-a-different-size');
      const secondStats = await lstat(filePath);
      await internals(distinctWatcher).emitEvent(EV.CHANGE, filePath, secondStats);
      scheduler.advanceBy(50);
      equal(distinctSpy.callCount, 2);
    });

    if (!isWindows) {
      it('should replay a rapid permission-only change', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const filePath = dpath('chmod-change.txt');
        await write(filePath, 'same-size');
        await chmod(filePath, 0o644);
        const firstStats = await lstat(filePath);
        const scheduler = new VirtualScheduler();
        const watcher = new chokidar.FSWatcher({ atomic: false }, scheduler);
        WATCHERS.push(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, spy);

        await internals(watcher).emitEvent(EV.CHANGE, filePath, firstStats);
        await chmod(filePath, 0o600);
        const secondStats = await lstat(filePath);
        equal(secondStats.size, firstStats.size);
        equal(secondStats.mtimeMs, firstStats.mtimeMs);
        await internals(watcher).emitEvent(EV.CHANGE, filePath, secondStats);
        scheduler.advanceBy(50);
        equal(spy.callCount, 2);
      });
    }

    it('should make close terminal and suppress a late ready event', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const watcher = cwatch(context.currentDir);
      const closePromise = watcher.close();
      const readySpy = createSpy<[], void>();
      watcher.on(EV.READY, readySpy);

      throws(() => watcher.add(context.currentDir), /Cannot add paths after FSWatcher\.close/);
      equal(watcher.close(), closePromise);
      await closePromise;
      await delay();
      equal(readySpy.called, false);
      equal(internals(watcher).abortController.signal.aborted, true);
    });

    it('should give atomic unlinks independent deadlines', async () => {
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher({ atomic: 120 }, scheduler);
      WATCHERS.push(watcher);
      const spy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, spy);

      await internals(watcher).emitEvent(EV.UNLINK, 'first.txt');
      scheduler.advanceBy(70);
      await internals(watcher).emitEvent(EV.UNLINK, 'second.txt');
      scheduler.advanceBy(50);

      ok(calledWith(spy, [EV.UNLINK, 'first.txt']));
      equal(calledWith(spy, [EV.UNLINK, 'second.txt']), false);
      scheduler.advanceBy(70);
      ok(calledWith(spy, [EV.UNLINK, 'second.txt']));
      equal(scheduler.activeCount, 0);
    });

    it('should publish a pending atomic unlink before the addDir that replaces it', async () => {
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher({ atomic: 100 }, scheduler);
      WATCHERS.push(watcher);
      const spy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, spy);

      await internals(watcher).emitEvent(EV.UNLINK, 'entry');
      await internals(watcher).emitEvent(EV.ADD_DIR, 'entry');
      scheduler.advanceBy(200);

      deepEqual(
        spy.calls.map(([event, path]) => [event, path]),
        [
          [EV.UNLINK, 'entry'],
          [EV.ADD_DIR, 'entry'],
        ]
      );
      equal(scheduler.activeCount, 0);
    });

    it('should unref policy timers for a non-persistent watcher', async () => {
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher({ atomic: 100, persistent: false }, scheduler);
      WATCHERS.push(watcher);

      await internals(watcher).emitEvent(EV.UNLINK, 'non-persistent.txt');

      equal(scheduler.activeCount, 1);
      equal(scheduler.referencedCount, 0);
    });

    it('should unref system timers for a non-persistent watcher', async () => {
      const timers: NodeJS.Timeout[] = [];
      const scheduler: Scheduler = {
        ...systemScheduler,
        setTimeout: (cb, delay) => {
          const timer = systemScheduler.setTimeout(cb, delay) as NodeJS.Timeout;
          timers.push(timer);
          return timer;
        },
      };
      const watcher = new chokidar.FSWatcher({ atomic: 100, persistent: false }, scheduler);
      WATCHERS.push(watcher);

      await internals(watcher).emitEvent(EV.UNLINK, 'non-persistent.txt');

      equal(timers.length, 1);
      equal(timers[0].hasRef(), false);
    });

    it('should cancel pending policy timers on close', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const unlinkPath = dpath('pending-unlink.txt');
      const writePath = dpath('pending-write.txt');
      const changePath = dpath('pending-change.txt');
      await Promise.all([
        write(unlinkPath, 'pending'),
        write(writePath, 'pending'),
        write(changePath, 'pending'),
      ]);
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          atomic: 1000,
          awaitWriteFinish: { pollInterval: 1000, stabilityThreshold: 1000 },
        },
        scheduler
      );
      WATCHERS.push(watcher);

      await internals(watcher).emitEvent(EV.UNLINK, unlinkPath);
      internals(watcher).awaitWriteFinish(writePath, 1000, EV.ADD, () => {});
      await internals(watcher).emitEvent(EV.CHANGE, changePath);
      equal(internals(watcher).pendingUnlinks.size, 1);
      equal(internals(watcher).pendingWrites.size, 1);
      equal(internals(watcher).pendingChangeEmissions.size, 1);
      equal(internals(watcher).eventStates.size, 3);
      equal(scheduler.activeCount, 3);

      await watcher.close();
      equal(internals(watcher).pendingUnlinks.size, 0);
      equal(internals(watcher).pendingWrites.size, 0);
      equal(internals(watcher).pendingChangeEmissions.size, 0);
      equal(internals(watcher).eventStates.size, 0);
      equal(scheduler.activeCount, 0);
    });

    it('should cancel canonical policy timers on unwatch', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const unlinkPath = dpath('unwatch-unlink.txt');
      const writePath = dpath('unwatch-write.txt');
      const changePath = dpath('unwatch-change.txt');
      await Promise.all([
        write(unlinkPath, 'pending'),
        write(writePath, 'pending'),
        write(changePath, 'pending'),
      ]);
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          cwd: context.currentDir,
          atomic: 1000,
          awaitWriteFinish: { pollInterval: 1000, stabilityThreshold: 1000 },
        },
        scheduler
      );
      WATCHERS.push(watcher);

      await internals(watcher).emitEvent(EV.UNLINK, unlinkPath);
      internals(watcher).awaitWriteFinish(writePath, 1000, EV.ADD, () => {});
      await internals(watcher).emitEvent(EV.CHANGE, changePath);
      equal(scheduler.activeCount, 3);

      watcher.unwatch([sp.basename(unlinkPath), sp.basename(writePath), sp.basename(changePath)]);

      equal(internals(watcher).pendingUnlinks.size, 0);
      equal(internals(watcher).pendingWrites.size, 0);
      equal(internals(watcher).pendingChangeEmissions.size, 0);
      equal(internals(watcher).eventStates.size, 0);
      equal(scheduler.activeCount, 0);
    });

    it('should close every owned polling resource below an unwatched directory', async () => {
      await mkdir(dpath('owned/subdir'), { recursive: true });
      await write(dpath('owned/subdir/file.txt'), 'value');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { usePolling: true, pollingInterval: 100, ignoreInitial: true, cwd: context.currentDir },
        scheduler
      );
      WATCHERS.push(watcher);
      const ready = waitForWatcher(watcher);
      watcher.add('owned');
      await ready;
      ok(scheduler.activeCount >= 3);

      watcher.unwatch('owned');
      await internals(watcher).drainTasks();

      equal(scheduler.activeCount, 0);
      equal(
        [...internals(watcher).closers.keys()].some((path) =>
          path.startsWith(internals(watcher).logicalKey(dpath('owned')))
        ),
        false
      );
    });

    it('should stabilize awaitWriteFinish with virtual time', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('stable.txt');
      await write(filePath, 'stable');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          awaitWriteFinish: { pollInterval: 10, stabilityThreshold: 30 },
        },
        scheduler
      );
      WATCHERS.push(watcher);
      internals(watcher).readyEmitted = true;
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, spy);

      await internals(watcher).emitEvent(EV.ADD, filePath);
      for (let elapsed = 10; elapsed <= 30; elapsed += 10) {
        scheduler.advanceBy(10);
        await internals(watcher).drainTasks();
      }

      ok(calledWith(spy, [filePath]));
      equal(internals(watcher).pendingWrites.size, 0);
      equal(scheduler.activeCount, 0);
    });

    it('should ignore permission errors during awaitWriteFinish', async () => {
      if (isWindows || process.getuid?.() === 0) return;
      const directory = dpath('restricted');
      await mkdir(directory, { recursive: true });
      const filePath = sp.join(directory, 'pending.txt');
      await write(filePath, 'pending');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { awaitWriteFinish: true, ignorePermissionErrors: true },
        scheduler
      );
      WATCHERS.push(watcher);
      internals(watcher).readyEmitted = true;
      const errorSpy = createSpy();
      watcher.on(EV.ERROR, errorSpy);

      await internals(watcher).emitEvent(EV.ADD, filePath);
      await chmod(directory, 0o600);
      try {
        scheduler.advanceBy(100);
        await internals(watcher).drainTasks();
        equal(errorSpy.callCount, 0);
        equal(internals(watcher).pendingWrites.size, 0);
      } finally {
        await chmod(directory, 0o700);
      }
    });

    it('should clean up a deleted AWF-pending add without emitting unlink', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('deleted-during-awf.txt');
      await write(filePath, 'pending');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          atomic: false,
          awaitWriteFinish: { pollInterval: 100, stabilityThreshold: 500 },
        },
        scheduler
      );
      WATCHERS.push(watcher);
      internals(watcher).readyEmitted = true;
      internals(watcher).directoryEntry(context.currentDir).add(sp.basename(filePath));
      internals(watcher).directoryEntry(dpath('another-awf-directory'));
      const closer = createSpy<[], void>();
      internals(watcher).addPathCloser(filePath, closer);
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, allSpy);

      await internals(watcher).emitEvent(EV.ADD, filePath);
      equal(internals(watcher).pendingWrites.size, 1);
      await unlink(filePath);
      scheduler.advanceBy(100);
      await internals(watcher).drainTasks();
      internals(watcher).removePath(context.currentDir, sp.basename(filePath), false);

      equal(getCallsWith(allSpy, [EV.UNLINK, filePath]).length, 0);
      equal(getCallsWith(allSpy, [EV.ADD, filePath]).length, 0);
      equal(internals(watcher).pendingWrites.size, 0);
      equal(
        internals(watcher).directoryEntry(context.currentDir).has(sp.basename(filePath)),
        false
      );
      equal(internals(watcher).closers.has(internals(watcher).logicalKey(filePath)), false);
      equal(closer.callCount, 1);
    });

    it('should await tasks and closers handed off after close starts', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      let release!: () => void;
      let closerFinished = false;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      internals(watcher).trackTask(
        (async () => {
          await barrier;
          internals(watcher).addPathCloser('late.txt', async () => {
            await delay(20);
            closerFinished = true;
          });
        })()
      );

      const closePromise = watcher.close();
      release();
      await closePromise;
      equal(closerFinished, true);
      equal(internals(watcher).tasks.size, 0);
      equal(internals(watcher).state, 'CLOSED');
    });

    it('should let a re-add supersede an in-flight initial scan', async () => {
      await mkdir(context.currentDir, { recursive: true });
      await write(dpath('existing.txt'), 'existing');
      const watcher = new chokidar.FSWatcher({
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      WATCHERS.push(watcher);
      const handler = internals(watcher).handler;
      const originalRead = handler.readDirectory.bind(handler);
      let releaseFirst!: () => void;
      let firstReadStarted!: () => void;
      const firstRead = new Promise<void>((resolve) => {
        firstReadStarted = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let intercepted = false;
      handler.readDirectory = async (...args) => {
        if (!intercepted) {
          intercepted = true;
          firstReadStarted();
          await barrier;
        }
        return originalRead(...args);
      };

      const ready = waitForWatcher(watcher);
      watcher.add(context.currentDir);
      await firstRead;
      watcher.unwatch(context.currentDir);
      watcher.add(context.currentDir);

      const key = internals(watcher).logicalKey(context.currentDir);
      for (let attempt = 0; attempt < 100 && !internals(watcher).closers.has(key); attempt++) {
        await delay(10);
      }
      ok(internals(watcher).closers.has(key), 'the replacement subscription was not registered');
      releaseFirst();
      await ready;
      await internals(watcher).drainTasks();
      equal(internals(watcher).closers.get(key)?.length, 1);

      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);
      const added = dpath('after-readd.txt');
      await write(added, 'after');
      await waitFor([[addSpy, 1, [added]]]);
      equal(getCallsWith(addSpy, [added]).length, 1);
    });

    it('should suppress raw callbacks after close', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      await watcher.close();
      const spy = createSpy<FSWatcherEventMap['raw'], void>();
      watcher.on(EV.RAW, spy);

      internals(watcher).emitRaw(EV.CHANGE, null, { watchedPath: context.currentDir });
      equal(spy.called, false);
    });
  });

  describe('owned polling', () => {
    it('should use the normal interval for extensionless paths', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('extensionless');
      await write(filePath, 'value');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          usePolling: true,
          pollingInterval: 10,
          pollingBinaryInterval: 100,
          persistent: false,
          ignoreInitial: true,
        },
        scheduler
      );
      WATCHERS.push(watcher);
      const ready = waitForWatcher(watcher);
      watcher.add(filePath);
      await ready;

      equal(scheduler.nextDelay, 10);
      equal(scheduler.referencedCount, 0);
    });

    it('should use the binary interval for recognized extensions', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('image.png');
      await write(filePath, 'value');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          usePolling: true,
          pollingInterval: 10,
          pollingBinaryInterval: 100,
          persistent: false,
          ignoreInitial: true,
        },
        scheduler
      );
      WATCHERS.push(watcher);
      const ready = waitForWatcher(watcher);
      watcher.add(filePath);
      await ready;

      equal(scheduler.nextDelay, 100);
      equal(scheduler.referencedCount, 0);
    });

    it('should detect deletion of an empty directly watched directory', async () => {
      const watchedDir = dpath('empty-polling-root');
      await mkdir(watchedDir, { recursive: true });
      const watcher = cwatch(watchedDir, {
        usePolling: true,
        pollingInterval: 10,
        ignoreInitial: true,
      });
      await waitForWatcher(watcher);
      const unlinkDirSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK_DIR, unlinkDirSpy);

      await rmr(watchedDir);
      await waitFor([[unlinkDirSpy, 1, [watchedDir]]]);
      equal(getCallsWith(unlinkDirSpy, [watchedDir]).length, 1);
    });

    it('should detect a missed symlink unlink through the deletion monitor', async () => {
      if (isWindows || isIBMi) return true;
      await mkdir(context.currentDir, { recursive: true });
      const targetPath = dpath('monitored-target.txt');
      const filePath = dpath('monitored-symlink.txt');
      await write(targetPath, 'value');
      await symlink(targetPath, filePath);
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { usePolling: false, pollingInterval: 25, ignoreInitial: true, atomic: false },
        scheduler
      );
      WATCHERS.push(watcher);
      internals(watcher).directoryEntry(context.currentDir).add(sp.basename(filePath));
      const closer = internals(watcher).handler.watchSymlinkDeletion(filePath, true);
      ok(closer);
      internals(watcher).addPathCloser(filePath, closer);
      const unlinkSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK, unlinkSpy);

      await unlink(filePath);
      scheduler.advanceBy(25);
      await delay();
      await internals(watcher).drainTasks();

      equal(getCallsWith(unlinkSpy, [filePath]).length, 1);
      await watcher.close();
      equal(scheduler.activeCount, 0);
    });

    it('should monitor a non-followed symlink without an exact native file handle', async () => {
      if (isWindows || isIBMi) return true;
      await mkdir(context.currentDir, { recursive: true });
      const targetPath = dpath('monitored-target-dir');
      const linkPath = dpath('monitored-dir-link');
      await mkdir(targetPath);
      await symlink(targetPath, linkPath);
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          usePolling: false,
          followSymlinks: false,
          pollingInterval: 25,
          ignoreInitial: true,
          atomic: false,
        },
        scheduler
      );
      WATCHERS.push(watcher);
      const handler = internals(watcher).handler;
      const fileCloser = handler.handleFile(linkPath, await lstat(linkPath), true);
      const deletionCloser = handler.watchSymlinkDeletion(linkPath, true);
      equal(fileCloser, undefined);
      ok(deletionCloser);
      internals(watcher).addPathCloser(linkPath, deletionCloser);
      const unlinkSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK, unlinkSpy);

      await unlink(linkPath);
      scheduler.advanceBy(25);
      await delay();
      await internals(watcher).drainTasks();

      equal(getCallsWith(unlinkSpy, [linkPath]).length, 1);
      await watcher.close();
      equal(scheduler.activeCount, 0);
    });

    it('should use directory resources rather than one native handle per regular file', async () => {
      if (isIBMi) return true;
      const root = dpath('directory-resource-tree');
      const nested = sp.join(root, 'nested');
      await mkdir(nested, { recursive: true });
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          write(sp.join(index % 2 === 0 ? root : nested, `file-${index}.txt`), 'initial')
        )
      );
      const before = backendTesting.nativeResourceCount();
      const watcher = cwatch(root, { backend: 'native', atomic: false });
      await waitForWatcher(watcher);

      const resources = backendTesting.nativeResourceCount() - before;
      ok(resources <= (isWindows ? 3 : 2), `opened ${resources} native resources`);

      const changed = sp.join(nested, 'file-1.txt');
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);
      await write(changed, 'changed');
      await waitFor([[spy, 1, [changed]]]);
    });

    it('should retire an exact file fallback and suppress its delayed directory echo', async () => {
      if (isIBMi) return true;
      const filePath = dpath('mapped-file-handoff.txt');
      await write(filePath, 'initial');
      const scheduler = new VirtualScheduler();
      const listeners: WatchListener<string>[] = [];
      let watcher: chokidar.FSWatcher | undefined;
      backendTesting.setNativeWatchFactory((_path, _options, listener) => {
        listeners.push(listener);
        return createFakeNativeWatcher();
      });

      try {
        watcher = new chokidar.FSWatcher(
          { backend: 'native', ignoreInitial: true, atomic: false },
          scheduler
        );
        WATCHERS.push(watcher);
        const state = internals(watcher);
        const initialStats = await lstat(filePath);
        state.handler.handleFile(filePath, initialStats, true, false, undefined, false, true);
        const closer = state.handler.subscribeMappedFile(
          filePath,
          filePath,
          state.createHelper(filePath),
          1,
          true
        );
        ok(closer);
        state.addPathCloser(filePath, closer);

        const [directoryListener, exactListener] = listeners;
        ok(directoryListener);
        ok(exactListener);
        equal(backendTesting.nativeResourceCount(), 2);

        const changes = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, changes);
        await write(filePath, 'first changed value');
        exactListener(EV.CHANGE, sp.basename(filePath));
        await state.drainTasks();
        equal(getCallsWith(changes, [filePath]).length, 1);
        equal(backendTesting.nativeResourceCount(), 1);

        scheduler.advanceBy(100);
        await delay(25);
        directoryListener(EV.CHANGE, sp.basename(filePath));
        await state.drainTasks();
        equal(getCallsWith(changes, [filePath]).length, 1);

        scheduler.advanceBy(100);
        await write(filePath, 'second changed value is distinct');
        await delay(20);
        directoryListener(EV.CHANGE, sp.basename(filePath));
        await state.drainTasks();
        equal(getCallsWith(changes, [filePath]).length, 2);

        scheduler.advanceBy(100);
        exactListener(EV.CHANGE, sp.basename(filePath));
        await state.drainTasks();
        equal(getCallsWith(changes, [filePath]).length, 2);

        const parentFirstPath = dpath('mapped-file-parent-first.txt');
        await write(parentFirstPath, 'initial');
        state.handler.handleFile(
          parentFirstPath,
          await lstat(parentFirstPath),
          true,
          false,
          undefined,
          false,
          true
        );
        const parentFirstCloser = state.handler.subscribeMappedFile(
          parentFirstPath,
          parentFirstPath,
          state.createHelper(parentFirstPath),
          1,
          true
        );
        ok(parentFirstCloser);
        state.addPathCloser(parentFirstPath, parentFirstCloser);
        const parentFirstExact = listeners[2];
        ok(parentFirstExact);
        equal(backendTesting.nativeResourceCount(), 2);

        await write(parentFirstPath, 'changed through parent');
        await delay(20);
        directoryListener(EV.CHANGE, sp.basename(parentFirstPath));
        await state.drainTasks();
        equal(getCallsWith(changes, [parentFirstPath]).length, 1);
        equal(backendTesting.nativeResourceCount(), 1);

        scheduler.advanceBy(100);
        parentFirstExact(EV.CHANGE, sp.basename(parentFirstPath));
        await state.drainTasks();
        equal(getCallsWith(changes, [parentFirstPath]).length, 1);
      } finally {
        if (watcher) await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should deterministically renegotiate interval and persistence', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('virtual-shared.txt');
      await write(filePath, 'before');
      const scheduler = new VirtualScheduler();
      const slow = new chokidar.FSWatcher(
        { usePolling: true, pollingInterval: 80, persistent: false, ignoreInitial: true },
        scheduler
      );
      const fast = new chokidar.FSWatcher(
        { usePolling: true, pollingInterval: 10, persistent: true, ignoreInitial: true },
        scheduler
      );
      WATCHERS.push(slow, fast);
      const slowReady = waitForWatcher(slow);
      slow.add(filePath);
      await slowReady;
      equal(scheduler.activeCount, 1);
      equal(scheduler.nextDelay, 80);
      equal(scheduler.referencedCount, 0);

      const fastReady = waitForWatcher(fast);
      fast.add(filePath);
      await fastReady;
      equal(scheduler.activeCount, 1);
      equal(scheduler.nextDelay, 10);
      equal(scheduler.referencedCount, 1);

      await fast.close();
      equal(scheduler.activeCount, 1);
      equal(scheduler.nextDelay, 80);
      equal(scheduler.referencedCount, 0);
      await slow.close();
      equal(scheduler.activeCount, 0);
    });

    it('should detect polling changes and clean up under virtual time', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('virtual-change.txt');
      await write(filePath, 'before');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { usePolling: true, pollingInterval: 25, ignoreInitial: true },
        scheduler
      );
      WATCHERS.push(watcher);
      const ready = waitForWatcher(watcher);
      watcher.add(filePath);
      await ready;
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);

      await write(filePath, 'after-with-a-different-size');
      const changed = new Promise<void>((resolve) => watcher.once(EV.CHANGE, () => resolve()));
      scheduler.advanceBy(25);
      await changed;
      await internals(watcher).drainTasks();

      ok(calledWith(spy, [filePath]));
      await watcher.close();
      equal(scheduler.activeCount, 0);
    });

    if (!isWindows) {
      it('should detect a polling permission-only change', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const filePath = dpath('polling-chmod.txt');
        await write(filePath, 'same-size');
        await chmod(filePath, 0o644);
        const watcher = cwatch(filePath, {
          usePolling: true,
          pollingInterval: 10,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, spy);

        await chmod(filePath, 0o600);
        await waitFor([spy]);
        ok(calledWith(spy, [filePath]));
      });
    }

    it('should preserve an external fs.watchFile listener', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('external.txt');
      await write(filePath, 'before');
      const externalSpy = createSpy();
      watchFile(filePath, { interval: 10 }, externalSpy);
      try {
        const watcher = cwatch(filePath, {
          usePolling: true,
          pollingInterval: 10,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        await watcher.close();

        await write(filePath, 'after');
        await waitFor([externalSpy]);
        ok(externalSpy.called);
      } finally {
        unwatchFile(filePath, externalSpy);
      }
    });

    it('should preserve slower subscribers when a faster subscriber closes', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('shared.txt');
      await write(filePath, 'before');
      const slow = cwatch(filePath, {
        usePolling: true,
        pollingInterval: 80,
        ignoreInitial: true,
      });
      const fast = cwatch(filePath, {
        usePolling: true,
        pollingInterval: 10,
        ignoreInitial: true,
      });
      await Promise.all([waitForWatcher(slow), waitForWatcher(fast)]);
      await fast.close();
      const spy = createSpy<EmitArgs, void>();
      slow.on(EV.CHANGE, spy);

      await write(filePath, 'after');
      await waitFor([spy]);
      ok(calledWith(spy, [filePath]));
    });

    it('should prevent a stale polling closer from closing a successor resource', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('successor.txt');
      await write(filePath, 'before');
      const first = cwatch(filePath, {
        usePolling: true,
        pollingInterval: 10,
        ignoreInitial: true,
      });
      await waitForWatcher(first);
      const staleCloser = [...internals(first).closers.values()].flat()[0];
      ok(staleCloser);
      await first.close();

      const successor = cwatch(filePath, {
        usePolling: true,
        pollingInterval: 10,
        ignoreInitial: true,
      });
      await waitForWatcher(successor);
      const spy = createSpy<EmitArgs, void>();
      successor.on(EV.CHANGE, spy);
      staleCloser();

      await write(filePath, 'after');
      await waitFor([spy]);
      ok(calledWith(spy, [filePath]));
    });

    for (const transition of ['size', 'inode', 'access-only'] as const) {
      if (transition === 'inode' && isWindows) continue;
      it(`should preserve polling ${transition} semantics with unchanged mtime and later atime`, async () => {
        await mkdir(context.currentDir, { recursive: true });
        const filePath = dpath(`preserved-${transition}.txt`);
        const replacementPath = dpath('replacement.txt');
        const timestamp = new Date('2020-01-01T00:00:00Z');
        const accessed = new Date('2021-01-01T00:00:00Z');
        await write(filePath, 'original');
        await write(replacementPath, 'replaced');
        await utimes(filePath, accessed, timestamp);
        await utimes(replacementPath, accessed, timestamp);
        const watcher = cwatch(filePath, {
          backend: 'polling',
          pollingInterval: 10,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, spy);

        if (transition === 'size') {
          // Publish the write and restored timestamp in one turn between polls.
          const { writeFileSync, utimesSync } = await import('node:fs');
          writeFileSync(filePath, 'a different length');
          utimesSync(filePath, accessed, timestamp);
        } else if (transition === 'inode') {
          await rename(replacementPath, filePath);
        } else {
          await utimes(filePath, new Date('2022-01-01T00:00:00Z'), timestamp);
        }
        for (let attempt = 0; attempt < 20; attempt++) {
          await delay(25);
          if (transition !== 'access-only' && spy.called) break;
        }
        equal(spy.callCount, transition === 'access-only' ? 0 : 1);
        if (transition !== 'access-only') ok(calledWith(spy, [filePath]));
      });
    }

    if (!isWindows) {
      it('should report a polling symlink retarget with unchanged mtime and later atime (#1508)', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const target = dpath('target.txt');
        const replacement = dpath('replacement.txt');
        const link = dpath('link.txt');
        const temporaryLink = dpath('temporary-link.txt');
        const timestamp = new Date('2020-01-01T00:00:00Z');
        const accessed = new Date('2021-01-01T00:00:00Z');
        await write(target, 'original');
        await write(replacement, 'replaced');
        await utimes(target, accessed, timestamp);
        await utimes(replacement, accessed, timestamp);
        await symlink(target, link);
        const watcher = cwatch(link, {
          backend: 'polling',
          pollingInterval: 10,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, spy);
        await symlink(replacement, temporaryLink);
        await rename(temporaryLink, link);
        for (let attempt = 0; attempt < 20 && !spy.called; attempt++) await delay(25);
        equal(spy.callCount, 1);
        ok(calledWith(spy, [link]));
      });
    }

    it('should detect a backwards mtime change', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('backwards-mtime.txt');
      await write(filePath, 'same-size');
      const future = new Date(Date.now() + 60_000);
      await utimes(filePath, future, future);
      const watcher = cwatch(filePath, {
        usePolling: true,
        pollingInterval: 10,
        ignoreInitial: true,
      });
      await waitForWatcher(watcher);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);

      const past = new Date(Date.now() - 60_000);
      await utimes(filePath, past, past);
      await waitFor([spy]);
      ok(calledWith(spy, [filePath]));
    });

    if (!isWindows) {
      it('should detect reliable inode replacement with equal size and mtime', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const filePath = dpath('inode.txt');
        const replacementPath = dpath('replacement.txt');
        const timestamp = new Date(Date.now() - 60_000);
        await write(filePath, 'same-size');
        await write(replacementPath, 'new-value');
        await utimes(filePath, timestamp, timestamp);
        await utimes(replacementPath, timestamp, timestamp);
        const watcher = cwatch(filePath, {
          usePolling: true,
          pollingInterval: 10,
          ignoreInitial: true,
        });
        await waitForWatcher(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, spy);

        await rename(replacementPath, filePath);
        await waitFor([spy]);
        ok(calledWith(spy, [filePath]));
      });
    }
  });

  describe('native resource generations', () => {
    if (!isIBMi) {
      (!isMacos || nativeReportsWatchedDirRemoval ? it : it.skip)(
        'should detect deletion of an empty directly watched native directory',
        async () => {
          const watchedDir = dpath('empty-native-root');
          await mkdir(watchedDir, { recursive: true });
          const watcher = cwatch(watchedDir, {
            usePolling: false,
            backend: 'native',
            ignoreInitial: true,
          });
          await waitForWatcher(watcher);
          const unlinkDirSpy = createSpy<EmitArgs, void>();
          watcher.on(EV.UNLINK_DIR, unlinkDirSpy);

          await rmr(watchedDir);
          await waitFor([[unlinkDirSpy, 1, [watchedDir]]]);
          equal(getCallsWith(unlinkDirSpy, [watchedDir]).length, 1);
        }
      );

      it('should not let stale native closers kill a successor after failure', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const first = cwatch(context.currentDir, {
          usePolling: false,
          backend: 'native',
          ignoreInitial: true,
        });
        const second = cwatch(context.currentDir, {
          usePolling: false,
          backend: 'native',
          ignoreInitial: true,
        });
        await Promise.all([waitForWatcher(first), waitForWatcher(second)]);
        const firstError = createSpy<[unknown], void>();
        const secondError = createSpy<[unknown], void>();
        first.on(EV.ERROR, firstError);
        second.on(EV.ERROR, secondError);
        const failure = Object.assign(new Error('simulated native failure'), { code: 'EIO' });

        equal(await backendTesting.failNativeWatch(context.currentDir, failure), true);
        equal(firstError.callCount, 1);
        equal(secondError.callCount, 1);

        const successor = cwatch(context.currentDir, {
          usePolling: false,
          backend: 'native',
          ignoreInitial: true,
        });
        await waitForWatcher(successor);
        await Promise.all([first.close(), second.close()]);
        const addSpy = createSpy<EmitArgs, void>();
        successor.on(EV.ADD, addSpy);
        const filePath = dpath('native-successor.txt');

        await write(filePath, 'successor');
        await waitFor([[addSpy, 1, [filePath]]]);
        equal(getCallsWith(addSpy, [filePath]).length, 1);
      });
    }
  });

  describe('scanner finalization', () => {
    it('should allow callers to override scanner depth', async () => {
      await mkdir(dpath('subdir'), { recursive: true });
      await write(dpath('subdir/nested.txt'), 'nested');
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const entries: string[] = [];
      const stream = internals(watcher).createScanStream(context.currentDir, { depth: 1 });
      ok(stream);
      await new Promise<void>((resolve, reject) => {
        stream.on('data', (entry) => entries.push(entry.path));
        stream.once(EV.ERROR, reject);
        stream.once('end', resolve);
      });

      ok(entries.includes(sp.join('subdir', 'nested.txt')));
      equal(internals(watcher).streams.size, 0);
    });

    it('should settle an interrupted directory scan and release the stream', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const helper = internals(watcher).createHelper(context.currentDir);
      const pending = internals(watcher).handler.readDirectory(
        context.currentDir,
        true,
        helper,
        undefined,
        context.currentDir,
        0
      );
      internals(watcher).streams.forEach((stream) => stream.destroy());
      await pending;

      equal(internals(watcher).streams.size, 0);
    });

    it('should settle and report an errored directory scan', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ERROR, errorSpy);
      const helper = internals(watcher).createHelper(context.currentDir);
      const pending = internals(watcher).handler.readDirectory(
        context.currentDir,
        true,
        helper,
        undefined,
        context.currentDir,
        0
      );
      const stream = [...internals(watcher).streams][0];
      ok(stream);
      const failure = Object.assign(new Error('simulated scanner failure'), { code: 'EIO' });
      stream.destroy(failure);
      await pending;

      equal(errorSpy.callCount, 1);
      equal(errorSpy.calls[0][0], failure);
      equal(internals(watcher).streams.size, 0);
    });
  });

  describe('reconciliation regressions', () => {
    it('should ignore an unchanged ambiguous parent invalidation for a direct native file', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('direct-parent-invalidation.txt');
      await write(file, 'unchanged');
      const watcher = cwatch(file, { backend: 'native', atomic: false });
      await waitForWatcher(watcher);
      const state = internals(watcher);
      equal(state.observed.get(state.logicalKey(file))?.transition, 'add');
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);
      const parent = sp.dirname(file);

      await state.handler.reconcileNativeTrigger(
        parent,
        state.createHelper(parent),
        {
          kind: 'native',
          resource: parent as BackendResourceKey,
          rawEvent: 'rename',
          relativePath: null,
          sequence: 1,
          observedAt: Date.now(),
        },
        file
      );

      equal(spy.callCount, 0);
    });

    it('should replay the latest invalidation coalesced during reconciliation', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const calls: string[] = [];
      let release!: () => void;
      let markStarted!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const scope = dpath('coalesced');

      const first = internals(watcher).enqueueReconciliation(scope, async () => {
        calls.push('first');
        markStarted();
        await barrier;
      });
      await started;
      const second = internals(watcher).enqueueReconciliation(scope, async () => {
        calls.push('second');
      });
      const third = internals(watcher).enqueueReconciliation(scope, async () => {
        calls.push('third');
      });
      release();
      await Promise.all([first, second, third]);

      deepEqual(calls, ['first', 'third']);
    });

    it('should remove a relative child that shares its root basename', async () => {
      await mkdir(dpath('foo/foo'), { recursive: true });
      const originalCwd = process.cwd();
      process.chdir(context.currentDir);
      try {
        const watcher = cwatch('foo', { ignoreInitial: true });
        await waitForWatcher(watcher);
        const spy = createSpy<EmitArgs, void>();
        watcher.on(EV.UNLINK_DIR, spy);

        await delay(100);
        await rmr(sp.join('foo', 'foo'));
        await waitFor([[spy, 1, [sp.join('foo', 'foo')]]]);
        ok(calledWith(spy, [sp.join('foo', 'foo')]));
        await watcher.close();
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should watch current directory spellings with trailing slashes', async () => {
      await mkdir(dpath('sub'), { recursive: true });
      await write(dpath('existing.txt'), 'initial');
      const originalCwd = process.cwd();
      const cases: Array<[string, chokidar.ChokidarOptions, string]> = [
        ['./', { backend: 'polling', pollingInterval: 10 }, ''],
        ['.\\', {}, ''],
        ['../', { cwd: 'sub' }, '..'],
      ];
      if (!isIBMi) cases.unshift(['./', { backend: 'native' }, '']);
      if (!isIBMi && canUseRecursiveWatch) {
        cases.unshift(['./', { backend: 'native-recursive' }, '']);
      }
      process.chdir(context.currentDir);
      try {
        for (const [index, [target, opts, prefix]] of cases.entries()) {
          const watcher = cwatch(target, { ...opts, ignoreInitial: true, atomic: false });
          const allSpy = createSpy<FSWatcherEventMap['all'], void>();
          watcher.on(EV.ALL, allSpy);
          try {
            await waitForWatcher(watcher);
            const expectedExisting = prefix ? sp.join(prefix, 'existing.txt') : 'existing.txt';
            equal(getCallsWith(allSpy, [EV.ADD, expectedExisting]).length, 0);
            if (opts.backend === 'native-recursive') {
              equal(internals(watcher).recursiveRoots.size, 1);
            }
            const created = `created-${index}.txt`;
            const expectedCreated = prefix ? sp.join(prefix, created) : created;
            await write(created, 'added');
            await waitFor([[allSpy, 1, [EV.ADD, expectedCreated]]]);
            await write(created, 'updated-content');
            await waitFor([[allSpy, 1, [EV.CHANGE, expectedCreated]]]);
            await unlink(created);
            await waitFor([[allSpy, 1, [EV.UNLINK, expectedCreated]]]);
          } finally {
            await watcher.close();
          }
        }
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should emit root addDir and honor dotfile ignores when watching ./', async () => {
      await mkdir(context.currentDir, { recursive: true });
      await write(dpath('visible.txt'), 'visible');
      await write(dpath('.hidden'), 'hidden');
      const originalCwd = process.cwd();
      process.chdir(context.currentDir);
      try {
        const watcher = cwatch('./', { ignored: /(^|[/\\])\../, atomic: false });
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, allSpy);
        try {
          await waitForWatcher(watcher);
          equal(getCallsWith(allSpy, [EV.ADD_DIR, '.']).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD, 'visible.txt']).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD, '.hidden']).length, 0);
          await write('later.txt', 'later');
          await waitFor([[allSpy, 1, [EV.ADD, 'later.txt']]]);
        } finally {
          await watcher.close();
        }
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should retain backend ownership while publishing ADD', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('throttled-add.txt');
      await write(filePath, 'value');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { usePolling: true, pollingInterval: 25, atomic: false },
        scheduler
      );
      WATCHERS.push(watcher);
      const closer = internals(watcher).handler.handleFile(
        filePath,
        await lstat(filePath),
        false,
        true
      );

      equal(typeof closer, 'function');
      equal(internals(watcher).directoryEntry(context.currentDir).has(sp.basename(filePath)), true);
      ok(scheduler.activeCount >= 1);
      internals(watcher).addPathCloser(filePath, closer!);
      await watcher.close();
      equal(scheduler.activeCount, 0);
    });

    it('should keep rapid add-unlink-recreate events truthful with and without atomic mode', async () => {
      await mkdir(context.currentDir, { recursive: true });
      for (const atomic of [false, true]) {
        const watcher = new chokidar.FSWatcher({ atomic });
        WATCHERS.push(watcher);
        const filePath = dpath(`rapid-final-${atomic}.txt`);
        await write(filePath, 'first');
        internals(watcher).directoryEntry(context.currentDir).add(sp.basename(filePath));
        internals(watcher).directoryEntry(dpath(`ownership-${atomic}`));
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, allSpy);

        await unlink(filePath);
        internals(watcher).removePath(context.currentDir, sp.basename(filePath), false);
        await write(filePath, 'second');
        internals(watcher).handler.handleFile(filePath, await lstat(filePath), false, false);

        if (atomic) {
          equal(getCallsWith(allSpy, [EV.UNLINK, filePath]).length, 0);
          equal(getCallsWith(allSpy, [EV.ADD, filePath]).length, 0);
          equal(getCallsWith(allSpy, [EV.CHANGE, filePath]).length, 1);
        } else {
          equal(getCallsWith(allSpy, [EV.UNLINK, filePath]).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD, filePath]).length, 1);
          equal(getCallsWith(allSpy, [EV.CHANGE, filePath]).length, 0);
        }
      }
    });
  });

  describe('recursive native reconciliation', () => {
    it('should collapse a native write echo but report a differing write in its window', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('recursive-write-burst.txt');
      await write(file, 'initial');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { backend: 'native-recursive', atomic: false },
        scheduler
      );
      WATCHERS.push(watcher);
      const root = sp.resolve(context.currentDir);
      const helper = internals(watcher).createHelper(root);
      helper.recursiveRoot = root;
      internals(watcher).directoryEntry(root).add(sp.basename(file));
      internals(watcher).recordObserved(file, await lstat(file), 'add', undefined, true);
      internals(watcher).tree.clearInitialCreates(root);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);
      const trigger = (sequence: number) => ({
        kind: 'native' as const,
        resource: root as BackendResourceKey,
        rawEvent: 'change' as const,
        relativePath: sp.basename(file),
        sequence,
        observedAt: scheduler.now(),
      });

      const lastSize = () => spy.calls.at(-1)?.[1]?.size;

      await write(file, 'one phase');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(1));
      equal(spy.callCount, 1);
      // The second phase lands after the first stat, inside the echo window:
      // it is a real write and must reach the change window, not be dropped.
      await write(file, 'one write, final phase');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(2));
      // A callback confirming the same stat fact is a pure echo.
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(3));
      equal(spy.callCount, 1);
      scheduler.advanceBy(50);
      equal(spy.callCount, 2);
      equal(lastSize(), Buffer.byteLength('one write, final phase'));

      // A different length keeps the fact distinct under coarse mtime granularity.
      await write(file, 'a distinct and longer later write');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(4));
      scheduler.advanceBy(50);
      equal(spy.callCount, 3);
      equal(lastSize(), Buffer.byteLength('a distinct and longer later write'));
    });

    it('should report a truncate-then-write as one change with the written stats', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('truncated-write.txt');
      await write(file, 'initial');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { backend: 'native-recursive', atomic: false },
        scheduler
      );
      WATCHERS.push(watcher);
      const root = sp.resolve(context.currentDir);
      const helper = internals(watcher).createHelper(root);
      helper.recursiveRoot = root;
      internals(watcher).directoryEntry(root).add(sp.basename(file));
      internals(watcher).recordObserved(file, await lstat(file), 'add', undefined, true);
      internals(watcher).tree.clearInitialCreates(root);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);
      const trigger = (sequence: number) => ({
        kind: 'native' as const,
        resource: root as BackendResourceKey,
        rawEvent: 'change' as const,
        relativePath: sp.basename(file),
        sequence,
        observedAt: scheduler.now(),
      });
      const lastSize = () => spy.calls.at(-1)?.[1]?.size;

      // As Windows on Node 22/24 reports writeFile: the truncation is stat'ed
      // before the data lands, then the data write arrives.
      await write(file, '');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(1));
      equal(spy.callCount, 0);
      await write(file, 'written data');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(2));
      // The data callback publishes at once, without waiting out the hold.
      equal(spy.callCount, 1);
      equal(lastSize(), Buffer.byteLength('written data'));
      scheduler.advanceBy(60);
      equal(spy.callCount, 1);

      // A file that really is emptied is still reported once the hold ends.
      await write(file, '');
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, trigger(3));
      equal(spy.callCount, 1);
      scheduler.advanceBy(10);
      equal(spy.callCount, 2);
      equal(lastSize(), 0);
      scheduler.advanceBy(50);
      equal(spy.callCount, 2);
    });

    it('should ignore a recursive invalidation whose stat fact is unchanged', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('recursive-unchanged.txt');
      await write(file, 'unchanged');
      const watcher = new chokidar.FSWatcher({ backend: 'native-recursive', atomic: false });
      WATCHERS.push(watcher);
      const root = sp.resolve(context.currentDir);
      const helper = internals(watcher).createHelper(root);
      helper.recursiveRoot = root;
      internals(watcher).directoryEntry(root).add(sp.basename(file));
      internals(watcher).recordObserved(file, await lstat(file), 'add', undefined, true);
      internals(watcher).tree.clearInitialCreates(root);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, spy);

      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: root as BackendResourceKey,
        rawEvent: 'change',
        relativePath: sp.basename(file),
        sequence: 1,
        observedAt: Date.now(),
      });

      equal(spy.callCount, 0);
    });

    it('should serialize out-of-order rename and change reconciliation for one root', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const root = sp.resolve(context.currentDir);
      const resource = root as BackendResourceKey;
      const renameTrigger = {
        kind: 'native' as const,
        resource,
        rawEvent: 'rename' as const,
        relativePath: 'renamed.txt',
        sequence: 1,
        observedAt: Date.now(),
      };
      const changeTrigger = {
        ...renameTrigger,
        rawEvent: 'change' as const,
        relativePath: 'changed.txt',
        sequence: 2,
      };
      const commits: string[] = [];
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = internals(watcher).handler.reconcileBackendTrigger(
        root,
        true,
        renameTrigger,
        async () => {
          await barrier;
          commits.push('rename');
        }
      );
      const second = internals(watcher).handler.reconcileBackendTrigger(
        root,
        true,
        changeTrigger,
        async () => {
          commits.push('change');
        }
      );

      await delay();
      deepEqual(commits, []);
      release();
      await Promise.all([first, second]);
      deepEqual(commits, ['rename', 'change']);
    });

    it('should not coalesce directory and exact-file scopes for one candidate', async () => {
      const watcher = new chokidar.FSWatcher();
      WATCHERS.push(watcher);
      const file = dpath('scope-change.txt');
      const resource = sp.resolve(context.currentDir) as BackendResourceKey;
      const commits: string[] = [];
      const directoryTrigger = {
        kind: 'native' as const,
        resource,
        rawEvent: 'change' as const,
        relativePath: sp.basename(file),
        sequence: 1,
        observedAt: Date.now(),
      };
      const fileTrigger = {
        ...directoryTrigger,
        resource: sp.resolve(file) as BackendResourceKey,
        relativePath: null,
        sequence: 2,
      };

      const directory = internals(watcher).handler.reconcileBackendTrigger(
        context.currentDir,
        true,
        directoryTrigger,
        () => {
          commits.push('directory');
        }
      );
      const exact = internals(watcher).handler.reconcileBackendTrigger(
        file,
        false,
        fileTrigger,
        () => {
          commits.push('file');
        }
      );
      await Promise.all([directory, exact]);

      deepEqual(commits.sort(), ['directory', 'file']);
    });

    it('should reconcile a null filename from the logical root', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const missing = dpath('missing-after-null.txt');
      await write(missing, 'present');
      const watcher = new chokidar.FSWatcher({ atomic: false });
      WATCHERS.push(watcher);
      internals(watcher).directoryEntry(context.currentDir).add(sp.basename(missing));
      const helper = internals(watcher).createHelper(context.currentDir);
      helper.recursiveRoot = context.currentDir;
      await unlink(missing);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK, spy);

      await internals(watcher).handler.reconcileNativeTrigger(context.currentDir, helper, {
        kind: 'native',
        resource: sp.resolve(context.currentDir) as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: null,
        sequence: 1,
        observedAt: Date.now(),
      });

      ok(calledWith(spy, [missing]));
    });

    it('should purge a missing subtree from a descendant-only recursive invalidation', async () => {
      const root = sp.resolve(context.currentDir);
      const outer = dpath('subdir');
      const removed = dpath('subdir/subdir2');
      const descendant = dpath('subdir/subdir2/subdir3');
      await mkdir(descendant, { recursive: true });
      const watcher = new chokidar.FSWatcher({ backend: 'native-recursive', atomic: false });
      WATCHERS.push(watcher);
      const helper = internals(watcher).createHelper(root);
      helper.recursiveRoot = root;
      internals(watcher).directoryEntry(root).add(sp.basename(outer));
      internals(watcher).directoryEntry(outer).add(sp.basename(removed));
      internals(watcher).directoryEntry(removed).add(sp.basename(descendant));
      internals(watcher).directoryEntry(descendant);
      const spy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK_DIR, spy);

      await rmr(removed);
      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: root as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.relative(root, descendant),
        sequence: 1,
        observedAt: Date.now(),
      });

      equal(spy.callCount, 2);
      ok(calledWith(spy, [descendant]));
      ok(calledWith(spy, [removed]));
    });

    it('should ignore a symlink removed before readlink when followSymlinks is false', async () => {
      const root = sp.resolve(context.currentDir);
      const target = dpath('symlink-target.txt');
      const link = dpath('vanished-link');
      await mkdir(root, { recursive: true });
      await write(target, 'target');
      await symlink(target, link);
      const watcher = new chokidar.FSWatcher({ followSymlinks: false, atomic: false });
      WATCHERS.push(watcher);
      const helper = internals(watcher).createHelper(root);
      const addSpy = createSpy<EmitArgs, void>();
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ADD, addSpy);
      watcher.on(EV.ERROR, errorSpy);
      const originalIsIgnored = watcher.isIgnored.bind(watcher);
      let intercepted = false;
      watcher.isIgnored = (path, stats) => {
        if (!intercepted && path === link && stats?.isSymbolicLink()) {
          intercepted = true;
          unlinkSync(link);
          return false;
        }
        return originalIsIgnored(path, stats);
      };

      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: root as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.basename(link),
        sequence: 1,
        observedAt: Date.now(),
      });
      await internals(watcher).drainTasks();

      equal(intercepted, true);
      equal(addSpy.callCount, 0);
      equal(errorSpy.callCount, 0);
      equal(internals(watcher).directoryEntry(root).has(sp.basename(link)), false);
      equal(internals(watcher).symlinkPaths.has(internals(watcher).logicalKey(link)), false);
    });

    it('should observe a regular file that replaces a symlink before readlink', async () => {
      const root = sp.resolve(context.currentDir);
      const target = dpath('symlink-target-einval.txt');
      const link = dpath('replaced-link');
      await mkdir(root, { recursive: true });
      await write(target, 'target');
      await symlink(target, link);
      const watcher = new chokidar.FSWatcher({ followSymlinks: false, atomic: false });
      WATCHERS.push(watcher);
      const helper = internals(watcher).createHelper(root);
      const addSpy = createSpy<EmitArgs, void>();
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ADD, addSpy);
      watcher.on(EV.ERROR, errorSpy);
      const originalIsIgnored = watcher.isIgnored.bind(watcher);
      let intercepted = false;
      watcher.isIgnored = (path, stats) => {
        if (!intercepted && path === link && stats?.isSymbolicLink()) {
          intercepted = true;
          unlinkSync(link);
          writeFileSync(link, 'regular');
          return false;
        }
        return originalIsIgnored(path, stats);
      };

      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: root as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.basename(link),
        sequence: 1,
        observedAt: Date.now(),
      });
      await internals(watcher).drainTasks();

      equal(intercepted, true);
      equal(errorSpy.callCount, 0);
      equal(addSpy.callCount, 1);
      equal(addSpy.calls[0][0], link);
      ok(addSpy.calls[0][1]?.isFile());
      equal(internals(watcher).directoryEntry(root).has(sp.basename(link)), true);
      equal(internals(watcher).symlinkPaths.has(internals(watcher).logicalKey(link)), false);
    });

    for (const direct of [true, false]) {
      it(`should recheck replacements during initial readlink (direct: ${direct})`, async () => {
        const root = dpath('initial-readlink');
        const link = sp.join(root, 'link');
        await mkdir(root, { recursive: true });
        await symlink('target', link, 'file');
        let replaced = false;
        const watcher = cwatch(direct ? link : root, {
          backend: 'native',
          followSymlinks: false,
          ignored: (_path, stats) => {
            if (!replaced && stats?.isSymbolicLink()) {
              replaced = true;
              unlinkSync(link);
              writeFileSync(link, 'replacement');
            }
            return !!stats?.isFile();
          },
        });
        const added = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, added);
        await waitForWatcher(watcher);
        equal(replaced, true);
        equal(added.callCount, 0);
        equal(internals(watcher).directoryEntry(root).has('link'), false);
        equal(internals(watcher).symlinkPaths.has(logicalPathKey(link)), false);
      });
    }

    it('should discard tracked link metadata when readlink races with replacement', async () => {
      const root = sp.resolve(context.currentDir);
      const link = dpath('tracked-link');
      await mkdir(root, { recursive: true });
      await symlink('target.txt', link, 'file');
      const watcher = new chokidar.FSWatcher({ followSymlinks: false, atomic: false });
      WATCHERS.push(watcher);
      const state = internals(watcher);
      const helper = state.createHelper(root);
      const notify = (sequence: number) =>
        state.handler.reconcileNativeTrigger(root, helper, {
          kind: 'native',
          resource: root as BackendResourceKey,
          rawEvent: 'rename',
          relativePath: sp.basename(link),
          sequence,
          observedAt: Date.now(),
        });
      await notify(1);
      ok(state.symlinkPaths.has(logicalPathKey(link)));
      const changed = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, changed);
      const original = watcher.isIgnored.bind(watcher);
      watcher.isIgnored = (path, stats) => {
        if (path === link && stats?.isSymbolicLink()) {
          unlinkSync(link);
          writeFileSync(link, 'replacement');
        }
        return original(path, stats);
      };
      await notify(2);
      equal(state.symlinkPaths.has(logicalPathKey(link)), false);
      equal(changed.callCount, 1);
      ok(changed.calls[0][1]?.isFile());
    });

    it('should ignore a symlink unwatched before readlink completes when followSymlinks is false', async () => {
      const root = sp.resolve(context.currentDir);
      const target = dpath('symlink-target-unwatch.txt');
      const link = dpath('unwatched-link');
      await mkdir(root, { recursive: true });
      await write(target, 'target');
      await symlink(target, link);
      const watcher = new chokidar.FSWatcher({ followSymlinks: false, atomic: false });
      WATCHERS.push(watcher);
      const helper = internals(watcher).createHelper(root);
      const addSpy = createSpy<EmitArgs, void>();
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ADD, addSpy);
      watcher.on(EV.ERROR, errorSpy);
      const originalIsIgnored = watcher.isIgnored.bind(watcher);
      let intercepted = false;
      watcher.isIgnored = (path, stats) => {
        if (!intercepted && path === link && stats?.isSymbolicLink()) {
          intercepted = true;
          watcher.unwatch(link);
          return false;
        }
        return originalIsIgnored(path, stats);
      };

      await internals(watcher).handler.reconcileNativeTrigger(root, helper, {
        kind: 'native',
        resource: root as BackendResourceKey,
        rawEvent: 'rename',
        relativePath: sp.basename(link),
        sequence: 1,
        observedAt: Date.now(),
      });
      await internals(watcher).drainTasks();

      equal(intercepted, true);
      equal(addSpy.callCount, 0);
      equal(errorSpy.callCount, 0);
      equal(internals(watcher).directoryEntry(root).has(sp.basename(link)), false);
      equal(internals(watcher).symlinkPaths.has(internals(watcher).logicalKey(link)), false);
    });

    if (!isIBMi) {
      it('should preserve relative presentation paths in recursive mode', async () => {
        const relativeRoot = sp.relative(process.cwd(), context.currentDir);
        const watcher = cwatch(relativeRoot, {
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        await waitForWatcher(watcher);
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, addSpy);
        const absoluteFile = dpath('relative-recursive.txt');
        const presentedFile = sp.join(relativeRoot, 'relative-recursive.txt');

        await write(absoluteFile, 'relative');
        await waitFor([[addSpy, 1, [presentedFile]]]);
        equal(getCallsWith(addSpy, [presentedFile]).length, 1);
      });

      if (canUseRecursiveWatch) {
        it('should match the normalized per-directory trace in recursive mode', async () => {
          const captureTrace = async (name: string, backend: 'native' | 'native-recursive') => {
            const root = dpath(name);
            await mkdir(root, { recursive: true });
            const watcher = cwatch(root, {
              backend,
              ignoreInitial: true,
              atomic: false,
            });
            await waitForWatcher(watcher);
            const spy = createSpy<FSWatcherEventMap['all'], void>();
            const rawSpy = createSpy<FSWatcherEventMap['raw'], void>();
            watcher.on(EV.ALL, spy);
            watcher.on(EV.RAW, rawSpy);
            const file = sp.join(root, 'trace.txt');
            const directory = sp.join(root, 'trace-dir');
            const child = sp.join(directory, 'inside.txt');
            const waitForStage = async (stage: string, event: EventName, path: string) => {
              try {
                await waitFor([[spy, 1, [event, path]]]);
              } catch {
                const normalized = spy.calls.map(
                  ([seenEvent, seenPath]) => `${seenEvent}:${sp.relative(root, seenPath)}`
                );
                const raw = rawSpy.calls.map(
                  ([rawEvent, rawPath]) => `${rawEvent}:${rawPath === null ? '<null>' : rawPath}`
                );
                throw new Error(
                  `timeout during ${name}/${stage}; events=${JSON.stringify(normalized)}; ` +
                    `raw=${JSON.stringify(raw)}`
                );
              }
            };

            await write(file, 'one');
            await waitForStage('add file', EV.ADD, file);
            await delay(60);
            await write(file, 'two-with-a-different-size');
            await waitForStage('change file', EV.CHANGE, file);
            await unlink(file);
            await waitForStage('unlink file', EV.UNLINK, file);
            await mkdir(directory);
            await waitForStage('add directory', EV.ADD_DIR, directory);
            await write(child, 'inside');
            await waitForStage('add child', EV.ADD, child);
            await unlink(child);
            await waitForStage('unlink child', EV.UNLINK, child);
            await rmr(directory);
            await waitForStage('unlink directory', EV.UNLINK_DIR, directory);
            await delay(100);

            const normalized = spy.calls.map(
              ([event, path]) => `${event}:${sp.relative(root, path)}`
            );
            const raw = rawSpy.calls.map(
              ([event, path]) => `${event}:${path === null ? '<null>' : path}`
            );
            await watcher.close();
            return { normalized, raw };
          };

          const perDirectory = await captureTrace('trace-per-directory', 'native');
          const recursive = await captureTrace('trace-recursive', 'native-recursive');
          const expected = [
            'add:trace.txt',
            'change:trace.txt',
            'unlink:trace.txt',
            'addDir:trace-dir',
            `add:${sp.join('trace-dir', 'inside.txt')}`,
            `unlink:${sp.join('trace-dir', 'inside.txt')}`,
            'unlinkDir:trace-dir',
          ];

          deepEqual(perDirectory.normalized, expected);
          deepEqual(
            recursive.normalized,
            expected,
            `recursive raw trace: ${JSON.stringify(recursive.raw)}`
          );
        });
      }

      it('should replay one recursive create during initial scan with raw emitted once', async () => {
        for (const ignoreInitial of [false, true]) {
          const root = dpath(`initial-replay-${ignoreInitial}`);
          await mkdir(root, { recursive: true });
          const watcher = new chokidar.FSWatcher({
            backend: 'native-recursive',
            ignoreInitial,
            atomic: false,
          });
          WATCHERS.push(watcher);
          const handler = internals(watcher).handler;
          let publish!: (event: 'rename' | 'change', filename: string | null) => void;
          backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
            publish = listener;
            return createFakeNativeWatcher();
          });
          const originalRead = handler.scanRecursiveTree.bind(handler);
          let readStarted!: () => void;
          let releaseRead!: () => void;
          const started = new Promise<void>((resolve) => {
            readStarted = resolve;
          });
          const barrier = new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
          let intercepted = false;
          handler.scanRecursiveTree = async (...args) => {
            if (!intercepted) {
              intercepted = true;
              readStarted();
              await barrier;
            }
            return originalRead(...args);
          };
          const rawSpy = createSpy<FSWatcherEventMap['raw'], void>();
          const addSpy = createSpy<EmitArgs, void>();
          const addDirSpy = createSpy<EmitArgs, void>();
          const changeSpy = createSpy<EmitArgs, void>();
          watcher
            .on(EV.RAW, rawSpy)
            .on(EV.ADD, addSpy)
            .on(EV.ADD_DIR, addDirSpy)
            .on(EV.CHANGE, changeSpy);

          try {
            const ready = waitForWatcher(watcher);
            watcher.add(root);
            await started;
            const created = sp.join(root, 'during.txt');
            await write(created, 'during scan');
            publish('rename', 'during.txt');
            const populated = sp.join(root, 'populated');
            const populatedChild = sp.join(populated, 'child.txt');
            await mkdir(populated);
            await write(populatedChild, 'populated during scan');
            publish('rename', 'populated');
            releaseRead();
            await ready;
            await internals(watcher).drainTasks();

            equal(rawSpy.callCount, 2);
            equal(getCallsWith(addSpy, [created]).length, 1);
            equal(getCallsWith(addDirSpy, [populated]).length, 1);
            equal(getCallsWith(addSpy, [populatedChild]).length, 1);
            equal(getCallsWith(changeSpy, [created]).length, 0);
          } finally {
            await watcher.close();
            backendTesting.setRecursiveWatchFactory();
          }
        }
      });

      it('should collapse recursive initialization buffer overflow to one root reconciliation', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
        });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          publish = listener;
          return createFakeNativeWatcher();
        });
        const originalRead = handler.scanRecursiveTree.bind(handler);
        const originalReconcile = handler.reconcileNativeTrigger.bind(handler);
        let releaseRead = () => {};
        let readStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          readStarted = resolve;
        });
        const barrier = new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        let intercepted = false;
        handler.scanRecursiveTree = async (...args) => {
          if (!intercepted) {
            intercepted = true;
            readStarted();
            await barrier;
          }
          return originalRead(...args);
        };
        const reconciled: Array<{ relativePath: string | null; sequence: number }> = [];
        handler.reconcileNativeTrigger = async (...args) => {
          reconciled.push({ relativePath: args[2].relativePath, sequence: args[2].sequence });
          return originalReconcile(...args);
        };

        try {
          const ready = waitForWatcher(watcher);
          watcher.add(context.currentDir);
          await started;
          for (let index = 0; index <= 1024; index++) {
            publish('change', `overflow-${index}.txt`);
          }
          releaseRead();
          await ready;

          deepEqual(reconciled, [{ relativePath: null, sequence: Number.MAX_SAFE_INTEGER }]);
        } finally {
          releaseRead();
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should classify only unsupported recursive construction errors as fallback', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const first = new chokidar.FSWatcher({ backend: 'native-recursive', ignoreInitial: true });
        const second = new chokidar.FSWatcher({ backend: 'native-recursive', ignoreInitial: true });
        WATCHERS.push(first, second);
        let attempts = 0;
        backendTesting.setRecursiveWatchFactory(() => {
          attempts += 1;
          throw Object.assign(new Error('recursive unsupported'), {
            code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
          });
        });
        try {
          const firstReady = waitForWatcher(first);
          first.add(context.currentDir);
          await firstReady;
          const secondReady = waitForWatcher(second);
          second.add(context.currentDir);
          await secondReady;

          equal(attempts, 1);
          equal(internals(first).recursiveRoots.size, 0);
          equal(internals(second).recursiveRoots.size, 0);
          const addSpy = createSpy<EmitArgs, void>();
          first.on(EV.ADD, addSpy);
          const added = dpath('unsupported-fallback.txt');
          await write(added, 'fallback');
          await waitFor([[addSpy, 1, [added]]]);
        } finally {
          await Promise.all([first.close(), second.close()]);
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should report operational recursive construction errors', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
        });
        WATCHERS.push(watcher);
        backendTesting.setRecursiveWatchFactory(() => {
          throw Object.assign(new Error('recursive permission denied'), { code: 'EACCES' });
        });
        try {
          const errorSpy = createSpy<[unknown], void>();
          watcher.on(EV.ERROR, errorSpy);
          const ready = new Promise<void>((resolve) => watcher.once(EV.READY, resolve));
          watcher.add(context.currentDir);
          await Promise.all([ready, waitFor([errorSpy])]);

          equal(errorSpy.callCount, 1);
          equal(internals(watcher).recursiveRoots.size, 0);
        } finally {
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should recompute recursive persistence across shared subscribers', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const first = new chokidar.FSWatcher({
          backend: 'native-recursive',
          persistent: false,
          ignoreInitial: true,
        });
        const second = new chokidar.FSWatcher({
          backend: 'native-recursive',
          persistent: true,
          ignoreInitial: true,
        });
        WATCHERS.push(first, second);
        let refs = 0;
        let unrefs = 0;
        backendTesting.setRecursiveWatchFactory((path, options, listener) => {
          const resource = nativeWatch(path, options, listener);
          const ref = resource.ref.bind(resource);
          const unref = resource.unref.bind(resource);
          resource.ref = () => {
            refs += 1;
            return ref();
          };
          resource.unref = () => {
            unrefs += 1;
            return unref();
          };
          return resource;
        });
        try {
          const firstReady = waitForWatcher(first);
          first.add(context.currentDir);
          await firstReady;
          if (internals(first).recursiveRoots.size === 0) return;
          equal(unrefs, 1);

          const secondReady = waitForWatcher(second);
          second.add(context.currentDir);
          await secondReady;
          equal(refs, 1);

          await second.close();
          equal(unrefs, 2);
        } finally {
          await Promise.all([first.close(), second.close()]);
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should reconcile populated directories moved into and removed from the tree', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const source = sp.join(FIXTURES_PATH, `move-source-${context.testId}`);
        await mkdir(source, { recursive: true });
        await write(sp.join(source, 'inside.txt'), 'inside');
        const destination = dpath('moved');
        const inside = sp.join(destination, 'inside.txt');
        const watcher = cwatch(context.currentDir, {
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        await waitForWatcher(watcher);
        const spy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, spy);

        await rename(source, destination);
        await waitFor([
          [spy, 1, [EV.ADD_DIR, destination]],
          [spy, 1, [EV.ADD, inside]],
        ]);
        await rmr(destination);
        await waitFor([
          [spy, 1, [EV.UNLINK, inside]],
          [spy, 1, [EV.UNLINK_DIR, destination]],
        ]);

        equal(getCallsWith(spy, [EV.ADD, inside]).length, 1);
      });

      it('should preserve distinct logical projections for symlink aliases', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const target = sp.join(FIXTURES_PATH, `alias-target-${context.testId}`);
        const firstAlias = dpath('first-alias');
        const secondAlias = dpath('second-alias');
        await mkdir(target, { recursive: true });
        await symlink(target, firstAlias, isWindows ? 'junction' : undefined);
        await symlink(target, secondAlias, isWindows ? 'junction' : undefined);
        const watcher = cwatch(context.currentDir, {
          backend: 'native-recursive',
          followSymlinks: true,
          ignoreInitial: true,
          atomic: false,
        });

        try {
          await waitForWatcher(watcher);
          const addSpy = createSpy<EmitArgs, void>();
          watcher.on(EV.ADD, addSpy);
          const targetFile = sp.join(target, 'aliased.txt');
          const firstProjection = sp.join(firstAlias, 'aliased.txt');
          const secondProjection = sp.join(secondAlias, 'aliased.txt');

          await write(targetFile, 'aliased');
          await waitFor([
            [addSpy, 1, [firstProjection]],
            [addSpy, 1, [secondProjection]],
          ]);

          equal(getCallsWith(addSpy, [firstProjection]).length, 1);
          equal(getCallsWith(addSpy, [secondProjection]).length, 1);
        } finally {
          await watcher.close();
          await rmr(target);
        }
      });

      it('should replace a followed symlink projection when its target changes', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const firstTarget = sp.join(FIXTURES_PATH, `first-link-target-${context.testId}`);
        const secondTarget = sp.join(FIXTURES_PATH, `second-link-target-${context.testId}`);
        const link = dpath('replacement-link');
        const oldProjection = sp.join(link, 'old.txt');
        const newProjection = sp.join(link, 'new.txt');
        await mkdir(firstTarget, { recursive: true });
        await mkdir(secondTarget, { recursive: true });
        await write(sp.join(firstTarget, 'old.txt'), 'old');
        await write(sp.join(secondTarget, 'new.txt'), 'new');
        await symlink(firstTarget, link, isWindows ? 'junction' : undefined);
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          followSymlinks: true,
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        const linkKey = internals(watcher).logicalKey(link);
        internals(watcher).directoryEntry(context.currentDir).add(sp.basename(link));
        internals(watcher).directoryEntry(link).add('old.txt');
        internals(watcher).symlinkPaths.set(linkKey, firstTarget);
        internals(watcher).recordObserved(link, await lstat(firstTarget), 'add', undefined, true);
        internals(watcher).tree.clearInitialCreates(context.currentDir);
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, allSpy);

        try {
          await rmr(link);
          await symlink(secondTarget, link, isWindows ? 'junction' : undefined);
          const helper = internals(watcher).createHelper(context.currentDir);
          helper.recursiveRoot = context.currentDir;
          await internals(watcher).handler.reconcileNativeTrigger(context.currentDir, helper, {
            kind: 'native',
            resource: sp.resolve(context.currentDir) as BackendResourceKey,
            rawEvent: 'rename',
            relativePath: sp.basename(link),
            sequence: 1,
            observedAt: Date.now(),
          });
          await internals(watcher).drainTasks();

          equal(getCallsWith(allSpy, [EV.UNLINK, oldProjection]).length, 1);
          equal(getCallsWith(allSpy, [EV.UNLINK_DIR, link]).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD_DIR, link]).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD, newProjection]).length, 1);
          equal(internals(watcher).directoryEntry(link).has('old.txt'), false);
          equal(internals(watcher).directoryEntry(link).has('new.txt'), true);
          equal(internals(watcher).symlinkPaths.get(linkKey), await realpath(secondTarget));
        } finally {
          await watcher.close();
          await Promise.all([rmr(firstTarget), rmr(secondTarget)]);
        }
      });

      it('should watch a directory symlink that replaces a tracked file', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const target = sp.join(FIXTURES_PATH, `file-link-target-${context.testId}`);
        const link = dpath('file-to-link');
        const child = sp.join(link, 'child.txt');
        await mkdir(target, { recursive: true });
        await write(sp.join(target, 'child.txt'), 'child');
        await write(link, 'original');
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          followSymlinks: true,
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        internals(watcher).directoryEntry(context.currentDir).add(sp.basename(link));
        internals(watcher).recordObserved(link, await lstat(link), 'add', undefined, true);
        internals(watcher).tree.clearInitialCreates(context.currentDir);
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, allSpy);

        try {
          await unlink(link);
          await symlink(target, link, isWindows ? 'junction' : undefined);
          const helper = internals(watcher).createHelper(context.currentDir);
          helper.recursiveRoot = context.currentDir;
          await internals(watcher).handler.reconcileNativeTrigger(context.currentDir, helper, {
            kind: 'native',
            resource: sp.resolve(context.currentDir) as BackendResourceKey,
            rawEvent: 'rename',
            relativePath: sp.basename(link),
            sequence: 1,
            observedAt: Date.now(),
          });
          await internals(watcher).drainTasks();

          equal(getCallsWith(allSpy, [EV.ADD_DIR, link]).length, 1);
          equal(getCallsWith(allSpy, [EV.ADD, child]).length, 1);
          equal(internals(watcher).directoryEntry(link).has('child.txt'), true);
        } finally {
          await watcher.close();
          await rmr(target);
        }
      });

      it('should keep recursive create-delete-recreate state truthful', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          publish = listener;
          return createFakeNativeWatcher();
        });
        const file = dpath('recursive-recreated.txt');
        const addSpy = createSpy<EmitArgs, void>();
        const unlinkSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, addSpy).on(EV.UNLINK, unlinkSpy);

        try {
          const ready = waitForWatcher(watcher);
          watcher.add(context.currentDir);
          await ready;

          await write(file, 'first');
          publish('rename', sp.basename(file));
          await internals(watcher).drainTasks();
          await unlink(file);
          publish('rename', sp.basename(file));
          await internals(watcher).drainTasks();
          await write(file, 'second');
          publish('rename', sp.basename(file));
          await internals(watcher).drainTasks();

          equal(getCallsWith(addSpy, [file]).length, 2);
          equal(getCallsWith(unlinkSpy, [file]).length, 1);
          equal(internals(watcher).directoryEntry(context.currentDir).has(sp.basename(file)), true);
          equal(internals(watcher).observed.has(internals(watcher).logicalKey(file)), true);
          equal((await lstat(file)).isFile(), true);
        } finally {
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should keep an exact-root recursive subscriber alive when another closes', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const first = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
        });
        const second = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
        });
        WATCHERS.push(first, second);
        const closeSpy = createSpy<[], void>();
        let factoryCalls = 0;
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          factoryCalls += 1;
          publish = listener;
          const resource = createFakeNativeWatcher();
          const close = resource.close.bind(resource);
          resource.close = () => {
            closeSpy();
            close();
          };
          return resource;
        });

        try {
          const firstReady = waitForWatcher(first);
          first.add(context.currentDir);
          await firstReady;
          const secondReady = waitForWatcher(second);
          second.add(context.currentDir);
          await secondReady;
          equal(factoryCalls, 1);

          await first.close();
          equal(closeSpy.callCount, 0);
          const spy = createSpy<EmitArgs, void>();
          second.on(EV.ADD, spy);
          const file = dpath('still-watched.txt');
          await write(file, 'value');
          publish('rename', sp.basename(file));
          await internals(second).drainTasks();

          equal(getCallsWith(spy, [file]).length, 1);
        } finally {
          await Promise.allSettled([first.close(), second.close()]);
          equal(closeSpy.callCount, 1);
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should use one native handle for a wide recursive tree (#1385, #1452)', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const directoryCount = 64;
        const directories = Array.from({ length: directoryCount }, (_, index) =>
          dpath(`wide-${index}`)
        );
        await Promise.all(directories.map((directory) => mkdir(directory)));
        await Promise.all(
          directories.map((directory, index) =>
            write(sp.join(directory, `file-${index}.txt`), 'watched')
          )
        );
        let factoryCalls = 0;
        const closeSpy = createSpy<[], void>();
        backendTesting.setRecursiveWatchFactory(() => {
          factoryCalls += 1;
          const resource = createFakeNativeWatcher();
          const close = resource.close.bind(resource);
          resource.close = () => {
            closeSpy();
            close();
          };
          return resource;
        });
        const watcher = cwatch(context.currentDir, {
          backend: 'native-recursive',
          ignoreInitial: true,
        });

        try {
          await waitForWatcher(watcher);
          equal(watcher.options.backend, 'native-recursive');
          equal(factoryCalls, 1);
          equal(internals(watcher).recursiveRoots.size, 1);
          ok(Object.keys(watcher.getWatched()).length >= directoryCount + 1);
        } finally {
          await watcher.close();
          equal(closeSpy.callCount, 1);
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should transactionally fall back after a recursive handle fails', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = cwatch(context.currentDir, {
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        await waitForWatcher(watcher);
        if (internals(watcher).recursiveRoots.size === 0) return;
        const errorSpy = createSpy<[unknown], void>();
        watcher.on(EV.ERROR, errorSpy);

        const simulated = Object.assign(new Error('simulated recursive failure'), {
          code: 'EIO',
        });
        equal(backendTesting.failRecursiveWatch(context.currentDir, simulated), true);
        await waitFor([errorSpy]);
        equal(internals(watcher).recursiveRoots.size, 0);

        const file = dpath('after-fallback.txt');
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, addSpy);
        await write(file, 'after fallback');
        await waitFor([[addSpy, 1, [file]]]);
        equal(getCallsWith(addSpy, [file]).length, 1);
      });

      it('should close while buffered recursive triggers are replaying', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          publish = listener;
          return createFakeNativeWatcher();
        });
        const originalRead = handler.scanRecursiveTree.bind(handler);
        const originalReconcile = handler.reconcileNativeTrigger.bind(handler);
        let releaseRead = () => {};
        let releaseReplay = () => {};
        let readStarted!: () => void;
        let replayStarted!: () => void;
        const readBarrier = new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        const replayBarrier = new Promise<void>((resolve) => {
          releaseReplay = resolve;
        });
        const reading = new Promise<void>((resolve) => {
          readStarted = resolve;
        });
        const replaying = new Promise<void>((resolve) => {
          replayStarted = resolve;
        });
        let blockedRead = false;
        let blockedReplay = false;
        handler.scanRecursiveTree = async (...args) => {
          if (!blockedRead) {
            blockedRead = true;
            readStarted();
            await readBarrier;
          }
          return originalRead(...args);
        };
        handler.reconcileNativeTrigger = async (...args) => {
          if (!blockedReplay) {
            blockedReplay = true;
            replayStarted();
            await replayBarrier;
          }
          return originalReconcile(...args);
        };
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        const readySpy = createSpy<[], void>();
        watcher.on(EV.ALL, allSpy).on(EV.READY, readySpy);

        try {
          watcher.add(context.currentDir);
          await reading;
          await write(dpath('during-replay.txt'), 'buffered');
          publish('rename', 'during-replay.txt');
          releaseRead();
          await replaying;
          const closing = watcher.close();
          releaseReplay();
          await closing;

          equal(internals(watcher).state, 'CLOSED');
          equal(internals(watcher).tasks.size, 0);
          equal(internals(watcher).recursiveRoots.size, 0);
          equal(allSpy.called, false);
          equal(readySpy.called, false);
        } finally {
          releaseRead();
          releaseReplay();
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should close while recursive runtime fallback is being established', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
        });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        backendTesting.setRecursiveWatchFactory(() => createFakeNativeWatcher());
        let releaseFallback = () => {};
        try {
          const ready = waitForWatcher(watcher);
          watcher.add(context.currentDir);
          await ready;

          const originalDir = handler.handleDirectory.bind(handler);
          let fallbackStarted!: () => void;
          const fallback = new Promise<void>((resolve) => {
            fallbackStarted = resolve;
          });
          const barrier = new Promise<void>((resolve) => {
            releaseFallback = resolve;
          });
          let intercepted = false;
          handler.handleDirectory = async (...args) => {
            const helper = args[5];
            if (!intercepted && helper.recursiveDisabled) {
              intercepted = true;
              fallbackStarted();
              await barrier;
            }
            return originalDir(...args);
          };

          const failure = Object.assign(new Error('close during fallback'), { code: 'EIO' });
          equal(backendTesting.failRecursiveWatch(context.currentDir, failure), true);
          await fallback;
          const closing = watcher.close();
          releaseFallback();
          await closing;

          equal(internals(watcher).state, 'CLOSED');
          equal(internals(watcher).tasks.size, 0);
          equal(internals(watcher).recursiveRoots.size, 0);
          equal(internals(watcher).closers.size, 0);
        } finally {
          releaseFallback();
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should close a followed-symlink child subscription during closer handoff', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const target = sp.join(FIXTURES_PATH, `child-target-${context.testId}`);
        const link = dpath('child-link');
        await mkdir(target, { recursive: true });
        await write(sp.join(target, 'inside.txt'), 'inside');
        await symlink(target, link, isWindows ? 'junction' : undefined);
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          followSymlinks: true,
          ignoreInitial: true,
        });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        backendTesting.setRecursiveWatchFactory(() => createFakeNativeWatcher());
        const originalDir = handler.handleDirectory.bind(handler);
        let releaseChild = () => {};
        let childCreated!: () => void;
        const childHandoff = new Promise<void>((resolve) => {
          childCreated = resolve;
        });
        const barrier = new Promise<void>((resolve) => {
          releaseChild = resolve;
        });
        let intercepted = false;
        handler.handleDirectory = async (...args) => {
          const closer = await originalDir(...args);
          if (!intercepted && sp.resolve(args[0]) === sp.resolve(link)) {
            intercepted = true;
            childCreated();
            await barrier;
          }
          return closer;
        };

        try {
          watcher.add(context.currentDir);
          await childHandoff;
          const closing = watcher.close();
          releaseChild();
          await closing;

          equal(internals(watcher).state, 'CLOSED');
          equal(internals(watcher).tasks.size, 0);
          equal(internals(watcher).closers.size, 0);
          equal(internals(watcher).recursiveRoots.size, 0);
        } finally {
          releaseChild();
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
          await rmr(target);
        }
      });

      it('should close a recursive subscription created during an initial scan race', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({ backend: 'native-recursive' });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        const originalRead = handler.scanRecursiveTree.bind(handler);
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
          release = resolve;
        });
        let intercepted = false;
        handler.scanRecursiveTree = async (...args) => {
          if (!intercepted) {
            intercepted = true;
            await barrier;
          }
          return originalRead(...args);
        };

        watcher.add(context.currentDir);
        await delay();
        const closed = watcher.close();
        release();
        await closed;

        equal(internals(watcher).state, 'CLOSED');
        equal(internals(watcher).tasks.size, 0);
      });

      it('should close a recursive subscription unwatched during its initial scan', async () => {
        await mkdir(context.currentDir, { recursive: true });
        const watcher = new chokidar.FSWatcher({ backend: 'native-recursive' });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        const originalRead = handler.scanRecursiveTree.bind(handler);
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
          release = resolve;
        });
        let intercepted = false;
        handler.scanRecursiveTree = async (...args) => {
          if (!intercepted) {
            intercepted = true;
            await barrier;
          }
          return originalRead(...args);
        };

        watcher.add(context.currentDir);
        await delay();
        watcher.unwatch(context.currentDir);
        release();
        await internals(watcher).drainTasks();

        equal(internals(watcher).recursiveRoots.size, 0);
        equal(
          internals(watcher).closers.has(internals(watcher).logicalKey(context.currentDir)),
          false
        );
      });
    }
  });

  describe('race regressions', () => {
    const nativeTrigger = (
      root: string,
      rawEvent: 'rename' | 'change',
      relativePath: string | null,
      observedAt: number
    ) => ({
      kind: 'native' as const,
      resource: root as BackendResourceKey,
      rawEvent,
      relativePath,
      sequence: observedAt,
      observedAt,
    });

    it('should report a write that lands after the stat of a create', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('created-then-written.txt');
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const root = sp.resolve(context.currentDir);
      const helper = internals(watcher).createHelper(root);
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, allSpy);
      const reconcile = (rawEvent: 'rename' | 'change', observedAt: number) =>
        internals(watcher).handler.reconcileNativeTrigger(
          root,
          helper,
          nativeTrigger(root, rawEvent, sp.basename(file), observedAt)
        );

      // Like `cmd > file`: the shell creates the file, the command writes later.
      await write(file, '');
      await reconcile('rename', 1000);
      await write(file, 'output arrives later');
      await reconcile('change', 1005);
      // A further callback that confirms the same stat fact is still an echo.
      await reconcile('change', 1006);

      deepEqual(
        allSpy.calls.map(([event, path, stats]) => [event, path, stats?.size]),
        [
          [EV.ADD, file, 0],
          [EV.CHANGE, file, Buffer.byteLength('output arrives later')],
        ]
      );
    });

    it('should announce a file created empty with the data written right after', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false }, scheduler);
      WATCHERS.push(watcher);
      watcher.readyEmitted = true;
      const root = sp.resolve(context.currentDir);
      const helper = internals(watcher).createHelper(root);
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, allSpy);
      const events = () => allSpy.calls.map(([event, path, stats]) => [event, path, stats?.size]);
      const reconcile = (file: string, rawEvent: 'rename' | 'change', observedAt: number) =>
        internals(watcher).handler.reconcileNativeTrigger(
          root,
          helper,
          nativeTrigger(root, rawEvent, sp.basename(file), observedAt)
        );

      // writeFile on a new file: created empty, its data lands within the hold.
      const quick = dpath('written-at-once.txt');
      await write(quick, '');
      await reconcile(quick, 'rename', 1000);
      deepEqual(events(), []);
      await write(quick, 'data');
      await reconcile(quick, 'change', 1002);
      deepEqual(events(), [[EV.ADD, quick, 4]]);
      scheduler.advanceBy(60);
      deepEqual(events(), [[EV.ADD, quick, 4]]);

      // Data that lands after the hold is a later write of an empty file.
      const late = dpath('written-later.txt');
      await write(late, '');
      await reconcile(late, 'rename', 2000);
      scheduler.advanceBy(10);
      deepEqual(events().slice(1), [[EV.ADD, late, 0]]);
      await write(late, 'later');
      await reconcile(late, 'change', 2050);
      deepEqual(events().slice(1), [
        [EV.ADD, late, 0],
        [EV.CHANGE, late, 5],
      ]);
    });

    it('should report every removal of a path recreated within 100 ms', async () => {
      await mkdir(context.currentDir, { recursive: true });
      for (const atomic of [false, true]) {
        const scheduler = new VirtualScheduler();
        const watcher = new chokidar.FSWatcher({ atomic }, scheduler);
        WATCHERS.push(watcher);
        const file = dpath(`removed-twice-${atomic}.txt`);
        const name = sp.basename(file);
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();
        watcher.on(EV.ALL, allSpy);
        await write(file, 'first');
        internals(watcher).directoryEntry(context.currentDir).add(name);

        await unlink(file);
        internals(watcher).removePath(context.currentDir, name);
        await write(file, 'second');
        internals(watcher).handler.handleFile(file, await lstat(file), false, false);
        await unlink(file);
        internals(watcher).removePath(context.currentDir, name);
        scheduler.advanceBy(100);

        equal(internals(watcher).directoryEntry(context.currentDir).has(name), false);
        deepEqual(
          allSpy.calls.map(([event]) => event),
          atomic ? [EV.CHANGE, EV.UNLINK] : [EV.UNLINK, EV.ADD, EV.UNLINK]
        );
      }
    });

    it('should never leave a path suppressed by an orphaned awaitWriteFinish wait', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('orphaned-awf.txt');
      await write(file, 'pending');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { atomic: false, awaitWriteFinish: { pollInterval: 10, stabilityThreshold: 30 } },
        scheduler
      );
      WATCHERS.push(watcher);
      internals(watcher).readyEmitted = true;
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);
      // A removal that does not cancel the wait (as the old 100 ms remove gate did).
      watcher.removePath = () => {};

      await internals(watcher).emitEvent(EV.ADD, file);
      await unlink(file);
      scheduler.advanceBy(10);
      await internals(watcher).drainTasks();
      equal(internals(watcher).pendingWrites.size, 0);

      await write(file, 'recreated');
      await internals(watcher).emitEvent(EV.ADD, file);
      for (let elapsed = 0; elapsed < 50; elapsed += 10) {
        scheduler.advanceBy(10);
        await internals(watcher).drainTasks();
      }
      equal(getCallsWith(addSpy, [file]).length, 1);
    });

    it('should not let an in-flight awaitWriteFinish stat adopt a newer wait', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('awf-generations.txt');
      await write(file, 'value');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        { atomic: false, awaitWriteFinish: { pollInterval: 10, stabilityThreshold: 30 } },
        scheduler
      );
      WATCHERS.push(watcher);
      const first = createSpy();
      const second = createSpy();

      internals(watcher).awaitWriteFinish(file, 30, EV.ADD, first);
      scheduler.advanceBy(10); // the first wait's stat is now in flight
      internals(watcher).events.cancelPath(file);
      internals(watcher).awaitWriteFinish(file, 30, EV.CHANGE, second);
      await internals(watcher).drainTasks();
      equal(scheduler.activeCount, 1);

      for (let elapsed = 0; elapsed < 40; elapsed += 10) {
        scheduler.advanceBy(10);
        await internals(watcher).drainTasks();
      }
      equal(first.callCount, 0);
      equal(second.callCount, 1);
      equal(internals(watcher).pendingWrites.size, 0);
      equal(scheduler.activeCount, 0);
    });

    it('should watch a deleted root file for its return while other directories are tracked', async () => {
      await mkdir(dpath('first'), { recursive: true });
      await mkdir(dpath('second'), { recursive: true });
      for (const options of [
        { backend: 'native' as const },
        { backend: 'polling' as const, pollingInterval: 10 },
      ]) {
        const returning = dpath(`first/returning-${options.backend}.txt`);
        const other = dpath(`second/other-${options.backend}.txt`);
        await write(returning, 'one');
        await write(other, 'two');
        const watcher = cwatch([returning, other], {
          ...options,
          ignoreInitial: true,
          atomic: false,
        });
        await waitForWatcher(watcher);
        const unlinkSpy = createSpy<EmitArgs, void>();
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.UNLINK, unlinkSpy).on(EV.ADD, addSpy);

        await unlink(returning);
        await waitFor([[unlinkSpy, 1, [returning]]]);
        await write(returning, 'back');
        await waitFor([[addSpy, 1, [returning]]]);
        await watcher.close();
      }
    });

    (!isMacos || nativeReportsWatchedDirRemoval ? it : it.skip)(
      'should watch a deleted root directory for its return',
      async () => {
        const root = dpath('returning-root');
        await mkdir(root, { recursive: true });
        const watcher = cwatch(root, { ignoreInitial: true, atomic: false });
        await waitForWatcher(watcher);
        const unlinkDirSpy = createSpy<EmitArgs, void>();
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.UNLINK_DIR, unlinkDirSpy).on(EV.ADD, addSpy);

        await rmr(root);
        await waitFor([[unlinkDirSpy, 1, [root]]]);
        await mkdir(root);
        const after = sp.join(root, 'after.txt');
        await write(after, 'after');
        await waitFor([[addSpy, 1, [after]]]);
      }
    );

    (!isWindows || nativeReportsWatchedDirRemoval ? it : it.skip)(
      'should keep waiting for a missing root after its parent is replaced',
      async () => {
        await mkdir(dpath('holder'), { recursive: true });
        const missing = dpath('holder/eventually.txt');
        const watcher = cwatch(missing, { backend: 'native', ignoreInitial: true, atomic: false });
        await waitForWatcher(watcher);
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ADD, addSpy);

        await rmr(dpath('holder'));
        await delay(200);
        await mkdir(dpath('holder'));
        await write(missing, 'finally');
        await waitFor([[addSpy, 1, [missing]]]);
      }
    );

    it('should not adopt siblings when a watched missing file flickers', async () => {
      await mkdir(context.currentDir, { recursive: true });
      await write(dpath('sibling-a.txt'), 'a');
      await write(dpath('sibling-b.txt'), 'b');
      const missing = dpath('flicker.txt');
      const watcher = cwatch(missing, { backend: 'native', ignoreInitial: true, atomic: false });
      await waitForWatcher(watcher);
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, allSpy);

      writeFileSync(missing, 'x');
      unlinkSync(missing);
      await delay(300);

      deepEqual(
        allSpy.calls.filter(([, path]) => path !== missing),
        []
      );
    });

    it('should not rescan the parent of a watched symlink for its siblings', async () => {
      const release = dpath('releases/1');
      const release2 = dpath('releases/2');
      mkdirSync(release, { recursive: true });
      mkdirSync(release2, { recursive: true });
      await write(sp.join(release, 'app.txt'), 'app');
      await write(sp.join(release2, 'next.txt'), 'next');
      const parentDir = dpath('same');
      mkdirSync(parentDir, { recursive: true });
      const links = [
        [sp.join(parentDir, 'current-dir'), release, 'dir'],
        [sp.join(parentDir, 'current-file'), sp.join(release, 'app.txt'), 'file'],
      ] as const;
      for (const [link, target, type] of links) {
        await symlink(target, link, type);
        const watcher = cwatch(link, { backend: 'native', ignoreInitial: true, atomic: false });
        await waitForWatcher(watcher);
        const state = internals(watcher);
        const originalRead = state.handler.readDirectory.bind(state.handler);
        const reads: string[] = [];
        state.handler.readDirectory = (...args) => {
          reads.push(sp.resolve(args[0]));
          return originalRead(...args);
        };
        const changeSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.CHANGE, changeSpy);

        const rawSpy = createSpy<FSWatcherEventMap['raw'], void>();
        watcher.on(EV.RAW, rawSpy);
        await write(sp.join(parentDir, `sibling-of-${type}.txt`), 'sibling');
        // A sibling sharing the parent's basename must not trigger a parent rescan either.
        await write(sp.join(parentDir, 'same'), `same-name-${type}`);
        await delay(300);
        await state.drainTasks();
        equal(reads.filter((path) => path === sp.resolve(parentDir)).length, 0);
        equal(
          rawSpy.calls.some(([, name]) => name?.includes('sibling-of-')),
          false
        );

        await write(sp.join(release, 'app.txt'), `changed through ${type}`);
        await waitFor([[changeSpy, 1]]);
        if (type === 'dir' && !isWindows) {
          // Retargeting a directly watched dir symlink must keep a single closer and emit no dir change.
          const addSpy = createSpy<EmitArgs, void>();
          const dirChangeSpy = createSpy<EmitArgs, void>();
          watcher.on(EV.ADD, addSpy).on(EV.CHANGE, dirChangeSpy);
          await symlink(release2, `${link}-next`, 'dir');
          await rename(`${link}-next`, link);
          await waitFor([[addSpy, 1, [sp.join(link, 'next.txt')]]]);
          await state.drainTasks();
          equal(state.closers.get(logicalPathKey(link))?.length, 1);
          equal(calledWith(dirChangeSpy, [link]), false);
        }
        await watcher.close();
      }
    });

    it('should not report sibling symlinks while polling for a missing file', async () => {
      await mkdir(context.currentDir, { recursive: true });
      await write(dpath('target.txt'), 'target');
      const sibling = dpath('sibling.txt');
      await symlink('target.txt', sibling, 'file');
      const missing = dpath('missing.txt');
      const checked: string[] = [];
      const watcher = cwatch(missing, {
        backend: 'polling',
        pollingInterval: 25,
        followSymlinks: false,
        ignored: (path) => {
          checked.push(path);
          return false;
        },
      });
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      watcher.on(EV.ALL, allSpy);
      await waitForWatcher(watcher);
      // Advance past Windows NTFS's 15.625 ms directory mtime tick before creating the file.
      await delay(50);

      await write(missing, 'now present');
      await waitFor([[allSpy, 1, [EV.ADD, missing]]]);
      await internals(watcher).drainTasks();
      equal(
        checked.some((path) => path.endsWith('sibling.txt')),
        false
      );
      deepEqual(
        allSpy.calls.map(([event, path]) => [event, path]),
        [[EV.ADD, missing]]
      );
    });

    it('should watch a parent added after a missing child', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const watcher = cwatch(dpath('not-yet.txt'), {
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      await waitForWatcher(watcher);
      watcher.add(context.currentDir);
      await internals(watcher).drainTasks();
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);

      const other = dpath('other.txt');
      await write(other, 'other');
      await waitFor([[addSpy, 1, [other]]]);
    });

    it('should replace a subdirectory deleted and recreated before its callbacks run', async () => {
      await mkdir(dpath('replaced'), { recursive: true });
      await write(dpath('replaced/old.txt'), 'old');
      const watcher = cwatch(context.currentDir, {
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      await waitForWatcher(watcher);
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);

      // Synchronously, so the replacement outpaces the deletion callbacks.
      rmSync(dpath('replaced'), { recursive: true });
      mkdirSync(dpath('replaced'));
      await delay(200);
      const added = dpath('replaced/new.txt');
      await write(added, 'new');
      await waitFor([[addSpy, 1, [added]]]);
    });

    it('should re-establish a native directory handle retired after a runtime error', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const watcher = cwatch(context.currentDir, {
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      await waitForWatcher(watcher);
      const errorSpy = createSpy();
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ERROR, errorSpy).on(EV.ADD, addSpy);

      const failure = Object.assign(new Error('simulated native failure'), { code: 'EIO' });
      equal(await backendTesting.failNativeWatch(context.currentDir, failure), true);
      equal(errorSpy.callCount, 1);
      ok(backendTesting.nativeResourceCount() >= 1);

      const file = dpath('after-native-failure.txt');
      await write(file, 'after');
      await waitFor([[addSpy, 1, [file]]]);
    });

    it('should not unlink an entry added after a rescan listed its directory', async () => {
      await mkdir(context.currentDir, { recursive: true });
      await write(dpath('listed.txt'), 'listed');
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const dir = context.currentDir;
      const state = internals(watcher);
      state.directoryEntry(dir).add('listed.txt');
      const createScanStream = watcher.createScanStream.bind(watcher);
      let paused: ReturnType<typeof createScanStream>;
      watcher.createScanStream = (root, options) => {
        paused = createScanStream(root, options);
        paused?.pause();
        return paused;
      };
      const unlinkSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.UNLINK, unlinkSpy);

      const scanning = state.handler.readDirectory(
        dir,
        false,
        state.createHelper(dir),
        undefined,
        dir,
        0
      );
      await delay(50); // the listing has been taken
      const late = dpath('late.txt');
      await write(late, 'late');
      // As the directory's own reconciliation queue would, concurrently.
      state.handler.handleFile(late, await lstat(late), false, false);
      paused!.resume();
      await scanning;

      equal(unlinkSpy.callCount, 0);
      equal(state.directoryEntry(dir).has('late.txt'), true);
    });

    it('should find files FSEvents dropped before the first directory callback', async () => {
      if (!isMacos) return;
      await mkdir(context.currentDir, { recursive: true });
      const dir = sp.resolve(context.currentDir);
      const nativeKey = (path: string) => realpathSync.native(path);
      const listeners = new Map<string, WatchListener<string>>();
      backendTesting.setNativeWatchFactory((path, _options, listener) => {
        listeners.set(nativeKey(path), listener);
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      WATCHERS.push(watcher);
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);

      try {
        watcher.add(context.currentDir);
        await waitForWatcher(watcher);
        // The stream dropped this creation; the next one is delivered.
        const dropped = dpath('dropped.txt');
        await write(dropped, 'dropped');
        const delivered = dpath('delivered.txt');
        await write(delivered, 'delivered');
        listeners.get(nativeKey(dir))!('rename', 'delivered.txt');
        await waitFor([
          [addSpy, 1, [delivered]],
          [addSpy, 1, [dropped]],
        ]);
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should replay invalidations that arrive during an overflow rescan', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const dir = sp.resolve(context.currentDir);
      const listeners = new Map<string, WatchListener<string>>();
      // Windows hands the factory the native (realpath) spelling, which may differ from `dir`.
      const nativeKey = (path: string) => realpathSync.native(path);
      backendTesting.setNativeWatchFactory((path, _options, listener) => {
        listeners.set(nativeKey(path), listener);
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      WATCHERS.push(watcher);
      const createScanStream = watcher.createScanStream.bind(watcher);
      const scans: NonNullable<ReturnType<typeof createScanStream>>[] = [];
      let scanned = () => {};
      const nextScan = () =>
        new Promise<void>((resolve) => {
          scanned = resolve;
        });
      watcher.createScanStream = (root, options) => {
        const stream = createScanStream(root, options);
        if (stream && sp.resolve(root) === dir) {
          stream.pause();
          scans.push(stream);
          scanned();
        }
        return stream;
      };
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);

      try {
        const ready = waitForWatcher(watcher);
        let scan = nextScan();
        watcher.add(context.currentDir);
        await scan;
        const listener = listeners.get(nativeKey(dir))!;
        for (let index = 0; index <= 1024; index++) listener('rename', `ghost-${index}.txt`);
        scan = nextScan();
        scans[0].resume();
        await scan; // the overflow rescan has taken its listing
        await delay(50);
        const late = dpath('late.txt');
        await write(late, 'late');
        listener('rename', 'late.txt');
        scans[1].resume();
        await ready;

        ok(calledWith(addSpy, [late]));
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should keep only the current file snapshots across overflow rescans', async () => {
      const root = dpath('overflow-rescans');
      await mkdir(root, { recursive: true });
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const state = internals(watcher);
      const helper = state.createHelper(root);
      const listed = new ListedFileSnapshots();
      for (let i = 0; i < 5; i++) {
        if (i) await unlink(sp.join(root, `file-${i - 1}`));
        const name = `file-${i}`;
        await write(sp.join(root, name), 'file');
        await state.handler.readDirectory(root, i === 0, helper, undefined, root, 0, listed);
        deepEqual([...listed.keys()], [name]);
      }
    });

    it('should report a rewrite after an empty overflow rescan and recreation', async () => {
      const root = dpath('overflow-recreation');
      await mkdir(root, { recursive: true });
      const file = sp.join(root, 'tracked.txt');
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const state = internals(watcher);
      const helper = state.createHelper(root);
      const listed = new ListedFileSnapshots();
      const scan = (initial = false) =>
        state.handler.readDirectory(root, initial, helper, undefined, root, 0, listed);
      const events: string[] = [];
      watcher.on(EV.ALL, (event) => events.push(event));
      // Only the rescans can report writes when the native callbacks were dropped.
      backendTesting.setNativeWatchFactory(() => createFakeNativeWatcher());
      try {
        await write(file, 'one');
        await scan(true);
        await unlink(file);
        await scan();
        await write(file, 'recreated');
        await scan();
        deepEqual(events, [EV.ADD, EV.UNLINK, EV.ADD]);
        await write(file, 'rewritten after recreation');
        await scan();
        deepEqual(events, [EV.ADD, EV.UNLINK, EV.ADD, EV.CHANGE]);
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should report writes to listed files whose callbacks overflowed', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('tracked.txt');
      await write(file, 'one');
      const listeners = new Map<string, WatchListener<string>>();
      // Windows hands the factory the native (realpath) spelling.
      const nativeKey = (path: string) => realpathSync.native(path);
      backendTesting.setNativeWatchFactory((path, _options, listener) => {
        listeners.set(nativeKey(path), listener);
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const changeSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.CHANGE, changeSpy).on(EV.ADD, (path) => {
        if (sp.resolve(path) !== sp.resolve(file)) return;
        writeFileSync(file, 'rewritten');
        const listener = listeners.get(nativeKey(context.currentDir))!;
        for (let index = 0; index <= 1024; index++) listener('rename', `ghost-${index}.txt`);
      });

      try {
        const ready = waitForWatcher(watcher);
        watcher.add(context.currentDir);
        await ready;

        ok(calledWith(changeSpy, [sp.resolve(file)]) || calledWith(changeSpy, [file]));
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should not emit a spurious change when a file is deleted and recreated across buffer overflows', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('tracked.txt');
      await write(file, 'one');
      const listeners = new Map<string, WatchListener<string>>();
      const nativeKey = (path: string) => realpathSync.native(path);
      backendTesting.setNativeWatchFactory((path, _options, listener) => {
        listeners.set(nativeKey(path), listener);
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const isTarget = (path: string) => sp.resolve(path) === sp.resolve(file);
      let adds = 0;
      let unlinks = 0;
      let changes = 0;
      const overflow = () => {
        const listener = listeners.get(nativeKey(context.currentDir))!;
        for (let index = 0; index <= 1024; index++) listener('rename', `ghost-${index}.txt`);
      };
      watcher
        .on(EV.ADD, (path) => {
          if (!isTarget(path)) return;
          if (++adds === 1) {
            unlinkSync(file);
            overflow();
          }
        })
        .on(EV.UNLINK, (path) => {
          if (!isTarget(path)) return;
          unlinks++;
          writeFileSync(file, 'recreated-with-longer-content');
          overflow();
        })
        .on(EV.CHANGE, (path) => {
          if (isTarget(path)) changes++;
        });

      try {
        const ready = waitForWatcher(watcher);
        watcher.add(context.currentDir);
        await ready;

        equal(adds, 2);
        equal(unlinks, 1);
        equal(changes, 0);
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    it('should not duplicate a change already replayed before a subsequent buffer overflow', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const file = dpath('tracked.txt');
      await write(file, 'one');
      const listeners = new Map<string, WatchListener<string>>();
      const nativeKey = (path: string) => realpathSync.native(path);
      backendTesting.setNativeWatchFactory((path, _options, listener) => {
        listeners.set(nativeKey(path), listener);
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
      WATCHERS.push(watcher);
      const isTarget = (path: string) => sp.resolve(path) === sp.resolve(file);
      let changes = 0;
      let overflowed = false;
      watcher
        .on(EV.ADD, (path) => {
          if (!isTarget(path)) return;
          writeFileSync(file, 'rewritten');
          const listener = listeners.get(nativeKey(context.currentDir))!;
          listener('change', sp.basename(file));
        })
        .on(EV.CHANGE, (path) => {
          if (!isTarget(path)) return;
          changes++;
          if (!overflowed) {
            overflowed = true;
            const listener = listeners.get(nativeKey(context.currentDir))!;
            for (let index = 0; index <= 1024; index++) listener('rename', `ghost-${index}.txt`);
          }
        });

      try {
        const ready = waitForWatcher(watcher);
        watcher.add(context.currentDir);
        await ready;

        equal(changes, 1);
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });

    if (canUseRecursiveWatch) {
      it('should subscribe nested directories after a recursive handle falls back', async () => {
        await mkdir(dpath('nested/deeper'), { recursive: true });
        const watcher = cwatch(context.currentDir, {
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        await waitForWatcher(watcher);
        if (internals(watcher).recursiveRoots.size === 0) return;
        const errorSpy = createSpy();
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ERROR, errorSpy).on(EV.ADD, addSpy);

        const failure = Object.assign(new Error('simulated recursive failure'), { code: 'EIO' });
        equal(backendTesting.failRecursiveWatch(context.currentDir, failure), true);
        await waitFor([errorSpy]);
        const nested = dpath('nested/inside.txt');
        const deep = dpath('nested/deeper/inside.txt');
        await write(nested, 'nested');
        await write(deep, 'deep');
        await waitFor([
          [addSpy, 1, [nested]],
          [addSpy, 1, [deep]],
        ]);
      });

      it('should fall back when a recursive handle fails while replaying its initial buffer', async () => {
        await mkdir(dpath('replay/nested'), { recursive: true });
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        const handler = internals(watcher).handler;
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          publish = listener;
          return createFakeNativeWatcher();
        });
        const originalRead = handler.scanRecursiveTree.bind(handler);
        const originalReconcile = handler.reconcileNativeTrigger.bind(handler);
        let releaseRead = () => {};
        let releaseReplay = () => {};
        let readStarted!: () => void;
        let replayStarted!: () => void;
        const readBarrier = new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        const replayBarrier = new Promise<void>((resolve) => {
          releaseReplay = resolve;
        });
        const reading = new Promise<void>((resolve) => {
          readStarted = resolve;
        });
        const replaying = new Promise<void>((resolve) => {
          replayStarted = resolve;
        });
        let blockedRead = false;
        let blockedReplay = false;
        handler.scanRecursiveTree = async (...args) => {
          if (!blockedRead) {
            blockedRead = true;
            readStarted();
            await readBarrier;
          }
          return originalRead(...args);
        };
        handler.reconcileNativeTrigger = async (...args) => {
          if (!blockedReplay) {
            blockedReplay = true;
            replayStarted();
            await replayBarrier;
          }
          return originalReconcile(...args);
        };
        const errorSpy = createSpy();
        const addSpy = createSpy<EmitArgs, void>();
        watcher.on(EV.ERROR, errorSpy).on(EV.ADD, addSpy);
        const ready = new Promise<void>((resolve) => watcher.once(EV.READY, () => resolve()));

        try {
          watcher.add(context.currentDir);
          await reading;
          publish('rename', 'replay');
          releaseRead();
          await replaying;
          const failure = Object.assign(new Error('failed during replay'), { code: 'EIO' });
          equal(backendTesting.failRecursiveWatch(context.currentDir, failure), true);
          releaseReplay();
          await ready;

          equal(internals(watcher).recursiveRoots.size, 0);
          ok(errorSpy.called);
          const added = dpath('replay/nested/after.txt');
          await write(added, 'after');
          await waitFor([[addSpy, 1, [added]]]);
        } finally {
          releaseRead();
          releaseReplay();
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should reconcile the whole tree after a nameless recursive invalidation', async () => {
        const root = dpath('tree');
        await mkdir(dpath('tree/sub'), { recursive: true });
        await write(dpath('tree/sub/gone.txt'), 'gone');
        await write(dpath('tree/sub/edited.txt'), 'before');
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        let publish!: (event: 'rename' | 'change', filename: string | null) => void;
        backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
          publish = listener;
          return createFakeNativeWatcher();
        });
        const allSpy = createSpy<FSWatcherEventMap['all'], void>();

        try {
          const ready = waitForWatcher(watcher);
          watcher.add(root);
          await ready;
          watcher.on(EV.ALL, allSpy);
          await write(dpath('tree/sub/deep.txt'), 'deep');
          await unlink(dpath('tree/sub/gone.txt'));
          await write(dpath('tree/sub/edited.txt'), 'after, and longer');
          // e.g. a ReadDirectoryChangesW buffer overflow reports no filename
          publish('change', null);
          await internals(watcher).drainTasks();

          deepEqual(
            allSpy.calls.map(([event, path]) => `${event}:${sp.relative(root, path)}`).sort(),
            [
              `${EV.ADD}:${sp.join('sub', 'deep.txt')}`,
              `${EV.CHANGE}:${sp.join('sub', 'edited.txt')}`,
              `${EV.UNLINK}:${sp.join('sub', 'gone.txt')}`,
            ].sort()
          );
        } finally {
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });
    }

    it('should cancel superseded per-path policy timers and suppress in-flight alwaysStat after removal', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const filePath = dpath('single-state.txt');
      await write(filePath, 'hello');
      const scheduler = new VirtualScheduler();
      const watcher = new chokidar.FSWatcher(
        {
          atomic: 1000,
          alwaysStat: true,
          awaitWriteFinish: { pollInterval: 1000, stabilityThreshold: 1000 },
        },
        scheduler
      );
      WATCHERS.push(watcher);
      const state = internals(watcher);

      // Transitioning pending-unlink -> awaiting-write-finish supersedes the unlink timer.
      await state.emitEvent(EV.UNLINK, filePath);
      equal(state.eventStates.get(logicalPathKey(filePath))?.kind, 'pending-unlink');
      equal(scheduler.activeCount, 1);
      state.awaitWriteFinish(filePath, 1000, EV.ADD, () => {});
      equal(state.eventStates.get(logicalPathKey(filePath))?.kind, 'awaiting-write-finish');
      equal(scheduler.activeCount, 1);

      // Removing a path while alwaysStat is in flight cancels the stale emission.
      state.events.cancelPath(filePath);
      equal(scheduler.activeCount, 0);
      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);
      const pendingEmit = state.emitEvent(EV.ADD, filePath);
      state.events.onPathRemoved(filePath);
      await pendingEmit;
      equal(addSpy.callCount, 0);
    });

    it('should close a multi-level missing root wait on unwatch and step down without adopting siblings', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const missingDeep = dpath('missing-a/missing-b/target.txt');
      const watcher = cwatch(missingDeep, {
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      await waitForWatcher(watcher);
      const state = internals(watcher);
      ok(state.closers.has(logicalPathKey(missingDeep)));

      watcher.unwatch(missingDeep);
      equal(state.closers.size, 0);
      await watcher.close();

      // Now verify stepping down when intermediate ancestors appear: siblings are never adopted.
      const stepWatcher = cwatch(missingDeep, {
        backend: 'native',
        ignoreInitial: true,
        atomic: false,
      });
      await waitForWatcher(stepWatcher);
      if (isMacos) await delay(200);
      const allSpy = createSpy<FSWatcherEventMap['all'], void>();
      stepWatcher.on(EV.ALL, allSpy);

      await mkdir(dpath('missing-a/missing-b'), { recursive: true });
      await delay(isMacos ? 300 : 150);
      await write(dpath('missing-a/sibling-a.txt'), 'ignored sibling');
      await write(dpath('missing-a/missing-b/sibling-b.txt'), 'ignored sibling');
      await write(missingDeep, 'arrived');
      await waitFor([[allSpy, 1, [EV.ADD, missingDeep]]]);
      await delay(150);
      deepEqual(
        allSpy.calls.filter(([, path]) => path !== missingDeep),
        []
      );
    });

    it('should not leave a broken followed symlink stuck in symlinkPaths across rescans', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const target = dpath('later-target.txt');
      const link = dpath('initially-broken-link.txt');
      await symlink(target, link, 'file');
      const watcher = cwatch(context.currentDir, {
        backend: 'native',
        followSymlinks: true,
        ignoreInitial: false,
        atomic: false,
      });
      await waitForWatcher(watcher);
      const state = internals(watcher);
      equal(state.symlinkPaths.has(logicalPathKey(link)), false);

      const addSpy = createSpy<EmitArgs, void>();
      watcher.on(EV.ADD, addSpy);
      await write(target, 'now valid');
      await state.handler.readDirectory(
        context.currentDir,
        false,
        state.createHelper(context.currentDir),
        undefined,
        context.currentDir,
        0
      );
      await waitFor([[addSpy, 1, [link]]]);
      equal(state.symlinkPaths.get(logicalPathKey(link)), await realpath(target));
    });

    it('should bound native resubscribes on repeated handle failures and close cleanly when detached', async () => {
      await mkdir(context.currentDir, { recursive: true });
      const targetKey = realpathSync.native(context.currentDir);
      let opened = 0;
      const watchers: ReturnType<typeof createFakeNativeWatcher>[] = [];
      backendTesting.setNativeWatchFactory((watchPath) => {
        const fake = createFakeNativeWatcher();
        if (realpathSync.native(watchPath) === targetKey) {
          opened += 1;
          watchers.push(fake);
        }
        return fake;
      });
      const watcher = new chokidar.FSWatcher({ backend: 'native', ignoreInitial: true });
      WATCHERS.push(watcher);
      const errorSpy = createSpy<[unknown], void>();
      watcher.on(EV.ERROR, errorSpy);
      try {
        const ready = waitForWatcher(watcher);
        watcher.add(context.currentDir);
        await ready;
        equal(opened, 1);

        // 3 consecutive failures re-subscribe 3 times (4 opens total); 4th failure detaches.
        for (let i = 0; i < 4; i++) {
          const failure = Object.assign(new Error(`failure ${i}`), { code: 'EIO' });
          equal(await backendTesting.failNativeWatch(context.currentDir, failure), true);
        }
        equal(opened, 4);
        equal(
          await backendTesting.failNativeWatch(
            context.currentDir,
            Object.assign(new Error('after detach'), { code: 'EIO' })
          ),
          false
        );
        equal(errorSpy.callCount, 4);
        await watcher.close();
        equal(backendTesting.nativeResourceCount(), 0);
      } finally {
        await watcher.close();
        backendTesting.setNativeWatchFactory();
      }
    });
  });

  describe('security regressions', () => {
    if (!isWindows) {
      it('should bound symlink DAG traversal linearly instead of blowing up exponentially', async () => {
        const dagRoot = dpath('symlink-dag');
        const depth = 14; // 2^14 = 16,384 logical paths if unbounded
        for (let i = 0; i <= depth; i++) {
          await mkdir(sp.join(dagRoot, `d${i}`), { recursive: true });
        }
        for (let i = 0; i < depth; i++) {
          await symlink(sp.join('..', `d${i + 1}`), sp.join(dagRoot, `d${i}`, 'a'));
          await symlink(sp.join('..', `d${i + 1}`), sp.join(dagRoot, `d${i}`, 'b'));
        }
        await write(sp.join(dagRoot, `d${depth}`, 'leaf.txt'), 'leaf');

        const backends: Array<'native' | 'native-recursive' | 'polling'> = canUseRecursiveWatch
          ? ['native', 'native-recursive', 'polling']
          : ['native', 'polling'];
        for (const backend of backends) {
          const added: string[] = [];
          const watcher = cwatch(sp.join(dagRoot, 'd0'), {
            backend,
            pollingInterval: 50,
            atomic: false,
          });
          watcher.on(EV.ADD, (path) => added.push(path));
          await waitForWatcher(watcher);

          const watchedCount = Object.keys(watcher.getWatched()).length;
          ok(
            watchedCount < 100,
            `expected bounded watched directories for ${backend}, got ${watchedCount}`
          );
          ok(
            added.some((path) => path.endsWith(`${sp.sep}leaf.txt`)),
            `expected leaf.txt to be discovered under ${backend}`
          );
          await watcher.close();
        }
      });

      it('should watch five direct symlink roots and two nested symlink aliases to the same target', async () => {
        const root = dpath('symlink-aliases');
        const shared = sp.join(root, 'shared');
        await mkdir(shared, { recursive: true });
        await write(sp.join(shared, 'item.txt'), 'ok');

        // 5 explicitly requested symlink roots pointing to the same target.
        const directRoots: string[] = [];
        for (let i = 0; i < 5; i++) {
          const alias = sp.join(root, `direct-${i}`);
          await symlink(shared, alias);
          directRoots.push(alias);
        }
        const directAdded: string[] = [];
        const directWatcher = cwatch(directRoots, { backend: 'native', atomic: false });
        directWatcher.on(EV.ADD, (path) => directAdded.push(path));
        await waitForWatcher(directWatcher);
        for (const alias of directRoots) {
          ok(
            directAdded.includes(sp.join(alias, 'item.txt')),
            `expected explicit symlink root ${alias} to discover item.txt`
          );
        }
        await directWatcher.close();

        // 2 nested symlink aliases (workspace/pkgA(link)/shared(link) and pkgB(link)/shared(link)).
        const ws = sp.join(root, 'ws');
        const pkgA = sp.join(root, 'pkg-a');
        const pkgB = sp.join(root, 'pkg-b');
        await mkdir(ws, { recursive: true });
        await mkdir(pkgA, { recursive: true });
        await mkdir(pkgB, { recursive: true });
        await symlink(shared, sp.join(pkgA, 'shared'));
        await symlink(shared, sp.join(pkgB, 'shared'));
        await symlink(pkgA, sp.join(ws, 'a'));
        await symlink(pkgB, sp.join(ws, 'b'));

        const nestedAdded: string[] = [];
        const nestedWatcher = cwatch(ws, { backend: 'native', atomic: false });
        nestedWatcher.on(EV.ADD, (path) => nestedAdded.push(path));
        await waitForWatcher(nestedWatcher);
        ok(nestedAdded.includes(sp.join(ws, 'a', 'shared', 'item.txt')));
        ok(nestedAdded.includes(sp.join(ws, 'b', 'shared', 'item.txt')));
        await nestedWatcher.close();
      });

      it('should not loop infinitely when watching a missing file inside an unreadable directory', async () => {
        const root = dpath('unreadable-missing');
        const locked = sp.join(root, 'locked');
        await mkdir(locked, { recursive: true });
        const missing = sp.join(locked, 'missing.txt');

        let watchCalls = 0;
        const errors: unknown[] = [];
        backendTesting.setNativeWatchFactory((watchPath, _options, _listener) => {
          if (sp.resolve(watchPath) === sp.resolve(locked)) {
            watchCalls += 1;
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          return createFakeNativeWatcher();
        });
        try {
          const watcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
          WATCHERS.push(watcher);
          watcher.on(EV.ERROR, (err) => errors.push(err));
          const ready = new Promise<void>((resolve) => watcher.once(EV.READY, resolve));
          watcher.add(missing);
          await ready;
          equal(watchCalls, 1);
          equal(errors.length, 1);
          await watcher.close();
        } finally {
          backendTesting.setNativeWatchFactory();
        }

        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          await chmod(locked, 0o000);
          try {
            const realErrors: unknown[] = [];
            const realWatcher = new chokidar.FSWatcher({ backend: 'native', atomic: false });
            WATCHERS.push(realWatcher);
            realWatcher.on(EV.ERROR, (err) => realErrors.push(err));
            const ready = new Promise<void>((resolve) => realWatcher.once(EV.READY, resolve));
            realWatcher.add(missing);
            await ready;
            ok(realErrors.length >= 1 && realErrors.length <= 2);
            await realWatcher.close();
          } finally {
            await chmod(locked, 0o700);
          }
        }
      });

      it('should stop subdirectory self-cycles on first hop under native-recursive', async () => {
        const root = dpath('recursive-sub-cycle');
        const sub = sp.join(root, 'sub');
        await mkdir(sub, { recursive: true });
        await write(sp.join(sub, 'file.txt'), 'ok');
        await symlink(sub, sp.join(sub, 'loop'));

        backendTesting.setRecursiveWatchFactory(() => createFakeNativeWatcher());
        const watcher = new chokidar.FSWatcher({
          backend: 'native-recursive',
          atomic: false,
        });
        WATCHERS.push(watcher);
        const added: string[] = [];
        const dirs: string[] = [];
        watcher.on(EV.ADD, (path) => added.push(path));
        watcher.on(EV.ADD_DIR, (path) => dirs.push(path));

        try {
          const ready = waitForWatcher(watcher);
          watcher.add(root);
          await ready;

          ok(added.includes(sp.join(sub, 'file.txt')));
          ok(dirs.includes(sp.join(sub, 'loop')));
          equal(
            added.some((path) => path.includes(`${sp.sep}loop${sp.sep}`)),
            false
          );
          equal(
            dirs.some((path) => path.includes(`${sp.sep}loop${sp.sep}`)),
            false
          );
        } finally {
          await watcher.close();
          backendTesting.setRecursiveWatchFactory();
        }
      });

      it('should not dereference symlinks inside the scanner stream', async () => {
        const root = dpath('no-follow-scanner');
        await mkdir(root, { recursive: true });
        await write(sp.join(root, 'target.txt'), 'ok');
        await symlink(root, sp.join(root, 'circular'));
        await symlink(sp.join(root, 'does-not-exist'), sp.join(root, 'dangling'));

        const watcher = new chokidar.FSWatcher({ followSymlinks: false });
        WATCHERS.push(watcher);
        const stream = internals(watcher).createScanStream(root, { depth: 0 });
        ok(stream);
        const warns: unknown[] = [];
        const entries: string[] = [];
        stream.on('warn', (err) => warns.push(err));
        await new Promise<void>((resolve, reject) => {
          stream.on('data', (entry) => entries.push(entry.path));
          stream.once(EV.ERROR, reject);
          stream.once('end', resolve);
        });
        equal(warns.length, 0);
        ok(entries.includes('circular'));
        ok(entries.includes('dangling'));
        ok(entries.includes('target.txt'));

        // Targeted preFilter skips sibling symlinks before stat/lstat.
        const targeted = internals(watcher).createScanStream(root, {
          depth: 0,
          preFilter: (entry) => entry.path === 'target.txt',
        });
        ok(targeted);
        const targetedEntries: string[] = [];
        const targetedWarns: unknown[] = [];
        targeted.on('warn', (err) => targetedWarns.push(err));
        await new Promise<void>((resolve, reject) => {
          targeted.on('data', (entry) => targetedEntries.push(entry.path));
          targeted.once(EV.ERROR, reject);
          targeted.once('end', resolve);
        });
        deepEqual(targetedEntries, ['target.txt']);
        equal(targetedWarns.length, 0);
      });
    }

    it('should enforce stats-based directory ignored predicates on runtime native-recursive triggers', async () => {
      const root = dpath('recursive-stats-ignore');
      const secret = sp.join(root, 'secret');
      const pub = sp.join(root, 'public');
      await mkdir(secret, { recursive: true });
      await mkdir(pub, { recursive: true });
      await write(sp.join(secret, 'initial.txt'), 'secret');
      await write(sp.join(pub, 'initial.txt'), 'public');

      let publish!: (event: 'rename' | 'change', filename: string | null) => void;
      backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
        publish = listener;
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({
        backend: 'native-recursive',
        atomic: false,
        ignored: (path, stats) => Boolean(stats?.isDirectory() && sp.basename(path) === 'secret'),
      });
      WATCHERS.push(watcher);
      const events: Array<[EventName, string]> = [];
      watcher.on(EV.ALL, (event, path) => events.push([event, path]));

      try {
        const ready = waitForWatcher(watcher);
        watcher.add(root);
        await ready;

        equal(
          events.some(([, path]) => path.includes(`${sp.sep}secret`)),
          false
        );

        events.length = 0;
        const runtimeSecret = sp.join(secret, 'runtime.txt');
        const nestedSecret = sp.join(secret, 'sub', 'deep.txt');
        const runtimePublic = sp.join(pub, 'runtime.txt');
        await mkdir(sp.dirname(nestedSecret), { recursive: true });
        await write(runtimeSecret, 'still-secret');
        await write(nestedSecret, 'deep-secret');
        await write(runtimePublic, 'allowed');

        publish('rename', sp.join('secret', 'runtime.txt'));
        publish('rename', sp.join('secret', 'sub', 'deep.txt'));
        publish('rename', sp.join('public', 'runtime.txt'));
        await internals(watcher).drainTasks();

        equal(
          events.some(([, path]) => path.includes(`${sp.sep}secret`)),
          false
        );
        equal(internals(watcher).watched.has(logicalPathKey(secret)), false);
        ok(events.some(([event, path]) => event === EV.ADD && path === runtimePublic));
      } finally {
        await watcher.close();
        backendTesting.setRecursiveWatchFactory();
      }
    });

    if (isLinux) {
      it('should not retire the shared Linux native handle when unlinking a same-named child', async () => {
        const root = dpath('same-name');
        await mkdir(root, { recursive: true });
        // Ensure directory birthtime predates the coarse kernel timestamp tick.
        await delay(70);

        let opened = 0;
        backendTesting.setNativeWatchFactory((path, options, listener) => {
          if (sp.resolve(path) === sp.resolve(root)) opened += 1;
          return nativeWatch(path, options, listener);
        });
        const watcher = new chokidar.FSWatcher({
          backend: 'native',
          ignoreInitial: true,
          atomic: false,
        });
        WATCHERS.push(watcher);
        const state = internals(watcher);
        const originalRead = state.handler.readDirectory.bind(state.handler);
        let rescans = 0;
        state.handler.readDirectory = (...args) => {
          if (sp.resolve(args[0]) === sp.resolve(root)) rescans += 1;
          return originalRead(...args);
        };

        try {
          const ready = waitForWatcher(watcher);
          watcher.add(root);
          await ready;
          equal(opened, 1);
          rescans = 0;

          const sameNamedChild = sp.join(root, sp.basename(root));
          for (let i = 0; i < 4; i++) {
            await write(sameNamedChild, `v${i}`);
            await delay(30);
            await unlink(sameNamedChild);
            await delay(30);
          }
          await state.drainTasks();
          equal(opened, 1);
          equal(rescans, 0);

          // Actual directory delete+recreate must still retire and re-establish the handle.
          const addSpy = createSpy<EmitArgs, void>();
          watcher.on(EV.ADD, addSpy);
          rmSync(root, { recursive: true });
          mkdirSync(root);
          await delay(100);
          const after = sp.join(root, 'after-replace.txt');
          await write(after, 'ok');
          await waitFor([[addSpy, 1, [after]]]);
          ok(opened >= 2);
        } finally {
          await watcher.close();
          backendTesting.setNativeWatchFactory();
        }
      });
    }

    it('should drop ignored triggers before the recursive replay buffer and bound overflow rescans', async () => {
      const root = dpath('replay-livelock');
      const noisy = sp.join(root, 'noisy');
      await mkdir(noisy, { recursive: true });
      await write(sp.join(root, 'ok.txt'), 'ok');

      let publish!: (event: 'rename' | 'change', filename: string | null) => void;
      backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
        publish = listener;
        return createFakeNativeWatcher();
      });
      const watcher = new chokidar.FSWatcher({
        backend: 'native-recursive',
        ignored: noisy,
        atomic: false,
      });
      WATCHERS.push(watcher);
      const state = internals(watcher);
      const originalRescan = state.handler.rescanRecursiveTree.bind(state.handler);
      let rescanCount = 0;
      state.handler.rescanRecursiveTree = async (...args) => {
        rescanCount += 1;
        return originalRescan(...args);
      };
      const originalScan = state.handler.scanRecursiveTree.bind(state.handler);
      let injectedIgnoredStorm = false;
      state.handler.scanRecursiveTree = (...args) => {
        if (!injectedIgnoredStorm) {
          injectedIgnoredStorm = true;
          for (let i = 0; i < 2000; i++) {
            publish('rename', sp.join('noisy', `burst-${i}.txt`));
          }
        }
        return originalScan(...args);
      };

      try {
        const ready = waitForWatcher(watcher);
        watcher.add(root);
        await ready;
        equal(rescanCount, 0);
      } finally {
        await watcher.close();
        backendTesting.setRecursiveWatchFactory();
      }

      // Now verify an unbounded storm of non-ignored triggers still settles `ready`.
      let stormPublish!: (event: 'rename' | 'change', filename: string | null) => void;
      backendTesting.setRecursiveWatchFactory((_path, _options, listener) => {
        stormPublish = listener;
        return createFakeNativeWatcher();
      });
      const stormWatcher = new chokidar.FSWatcher({
        backend: 'native-recursive',
        atomic: false,
      });
      WATCHERS.push(stormWatcher);
      const stormState = internals(stormWatcher);
      const stormOriginalRescan = stormState.handler.rescanRecursiveTree.bind(stormState.handler);
      let stormRescans = 0;
      let stormTriggerOverflow = true;
      stormState.handler.rescanRecursiveTree = async (...args) => {
        stormRescans += 1;
        if (stormTriggerOverflow && stormRescans <= 10) {
          for (let i = 0; i <= 1024; i++) {
            stormPublish('rename', `storm-${stormRescans}-${i}.txt`);
          }
        }
        return stormOriginalRescan(...args);
      };
      const stormOriginalScan = stormState.handler.scanRecursiveTree.bind(stormState.handler);
      let triggeredInitial = false;
      stormState.handler.scanRecursiveTree = (...args) => {
        if (!triggeredInitial) {
          triggeredInitial = true;
          for (let i = 0; i <= 1024; i++) {
            stormPublish('rename', `initial-storm-${i}.txt`);
          }
        }
        return stormOriginalScan(...args);
      };

      try {
        const ready = waitForWatcher(stormWatcher);
        stormWatcher.add(root);
        await ready;
        stormTriggerOverflow = false;
        ok(stormRescans >= 1 && stormRescans <= 6, `expected bounded rescans, got ${stormRescans}`);
      } finally {
        await stormWatcher.close();
        backendTesting.setRecursiveWatchFactory();
      }
    });
  });
}
