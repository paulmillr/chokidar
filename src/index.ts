/*! chokidar - MIT License (c) 2012 Paul Miller (paulmillr.com) */
import { EventEmitter } from 'node:events';
import { type Dirent, realpathSync, type Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import * as sp from 'node:path';
import { type EntryInfo, ReaddirpStream } from 'readdirp';
import { selectBackend } from './backend.js';
import { EventPolicy } from './policy.js';
import { ObservationEngine } from './reconcile.js';
import {
  type ChokidarOptions,
  cloneOwnedMatcher,
  compileMatchers,
  type EmitArgs,
  EVENTS as EV,
  type EventName,
  type FSWInstanceOptions,
  isCleanPosixPath,
  isIBMi,
  isMatcherObject,
  isMissingError,
  isPermissionError,
  isSameOrInside,
  isStrictlyInside,
  isWindows,
  logicalPathKey,
  type Matcher,
  type MatcherObject,
  type MatchFunction,
  normalizeMatcher,
  normalizePath,
  numberStats,
  type Path,
  type Scheduler,
  systemScheduler,
  type WatchBackend,
  type WatchHandlers,
  WatchHelper,
} from './runtime.js';
import { LifecycleScope, ReconciliationQueue, type ScanStreamOptions, TreeState } from './tree.js';

export type {
  AWF,
  BackendStrategy,
  ChokidarOptions,
  EmitArgs,
  EmitArgsWithName,
  EmitErrorArgs,
  FSWInstanceOptions,
  Matcher,
  MatcherObject,
  MatchFunction,
  Scheduler,
  SchedulerTimer,
  Throttler,
  ThrottleType,
  WatchBackend,
} from './runtime.js';

const DOT_RE = /\..*\.(sw[px])$|~$|\.subl.*\.tmp/;
const WATCH_BACKENDS = new Set<WatchBackend>(['auto', 'native', 'native-recursive', 'polling']);
const DEF_AWF = Object.freeze({ stabilityThreshold: 2000, pollInterval: 100 });

// Never dereference symlinks inside readdirp; optional preFilter skips lstat on targeted scans.
class NoFollowScanStream extends ReaddirpStream {
  private readonly preFilter?: (entry: EntryInfo) => boolean;

  constructor(options: ScanStreamOptions & { root: string }) {
    const { preFilter, ...readdirpOpts } = options;
    super(readdirpOpts);
    this.preFilter = preFilter;
  }

  override _formatEntry(dirent: string | Dirent, path: string) {
    if (this.preFilter) {
      const basename = typeof dirent === 'string' ? dirent : dirent.name;
      const fullPath = sp.join(path, basename);
      if (!this.preFilter({ path: fullPath.slice(this._relStart), fullPath, basename })) return;
    }
    return super._formatEntry(dirent, path);
  }

  override _getEntryType(entry: EntryInfo): '' | 'file' | 'directory' {
    const stats = entry && this._statsProp in entry ? entry[this._statsProp] : undefined;
    if (!stats) return '';
    return stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : '';
  }
}

function* ancestorKeys(path: Path): Generator<string> {
  let current = sp.resolve(path);
  for (let parent = sp.dirname(current); parent !== current; parent = sp.dirname(parent)) {
    yield logicalPathKey(parent);
    current = parent;
  }
}

function resolveCanonicalPath(path: string): string | undefined {
  let current = sp.resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(current);
      return suffix.length === 0 ? real : sp.join(real, ...suffix.reverse());
    } catch (error) {
      if (!isMissingError(error)) return;
    }
    const parent = sp.dirname(current);
    if (parent === current) return;
    suffix.push(sp.basename(current));
    current = parent;
  }
}

const ignoreKey = (path: string): string => (isWindows ? path.toLowerCase() : path);

function resolveIgnorePath(path: string, follow: boolean): string | undefined {
  if (follow) return resolveCanonicalPath(path);
  const parent = resolveCanonicalPath(sp.dirname(path));
  return parent === undefined ? undefined : sp.join(parent, sp.basename(path));
}

function compilePathIgnores(paths: MatcherObject[], follow: boolean) {
  const exact = new Set<string>();
  const subtrees = new Set<string>();
  const add = (path: string, recursive?: boolean) => {
    const key = ignoreKey(path);
    exact.add(key);
    if (recursive) subtrees.add(key);
  };
  for (const { path, recursive } of paths) {
    add(path, recursive);
    const real = resolveIgnorePath(path, follow);
    if (real !== undefined) add(real, recursive);
  }
  const inSubtree = (path: string) => {
    if (subtrees.size === 0) return false;
    for (let key = ignoreKey(path); ; ) {
      if (subtrees.has(key)) return true;
      const parent = sp.dirname(key);
      if (parent === key) return false;
      key = parent;
    }
  };

  let lastDir: string | undefined;
  let realDir: string | undefined;
  let dirIgnored = false;
  return (candidate: string, scannedFile: boolean, ancestor: boolean) => {
    const path =
      !isWindows && isCleanPosixPath(candidate) && !candidate.endsWith('/')
        ? candidate
        : sp.resolve(candidate);
    if (!ancestor && exact.has(ignoreKey(path))) return true;
    if (scannedFile) {
      const dir = sp.dirname(path);
      if (dir !== lastDir) {
        lastDir = dir;
        realDir = resolveCanonicalPath(dir);
        dirIgnored =
          inSubtree(dir) || (realDir !== undefined && realDir !== dir && inSubtree(realDir));
      }
      return (
        dirIgnored ||
        (realDir !== undefined &&
          realDir !== dir &&
          exact.has(ignoreKey(sp.join(realDir, sp.basename(path)))))
      );
    }
    if (inSubtree(path)) return true;
    const real = resolveIgnorePath(path, follow);
    return (
      real !== undefined &&
      real !== path &&
      ((!ancestor && exact.has(ignoreKey(real))) || inSubtree(real))
    );
  };
}

const arrify = <T>(item: T | T[]): T[] => (Array.isArray(item) ? item : [item]);

function unifyPaths(paths_: Path | Path[]): Path[] {
  const paths = arrify(paths_).flat();
  if (!paths.every((p) => typeof p === 'string')) {
    throw new TypeError(`Non-string provided as watch path: ${paths}`);
  }
  return paths.map(normalizePath);
}

const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0;

function validateFinite(name: string, value: number, positive: boolean): void {
  if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0)) {
    throw new TypeError(
      `${name} must be a finite ${positive ? 'number greater than zero' : 'non-negative number'}`
    );
  }
}

function validateOptions(opts: FSWInstanceOptions): void {
  validateFinite('pollingInterval', opts.pollingInterval, true);
  validateFinite('pollingBinaryInterval', opts.pollingBinaryInterval, true);
  if (typeof opts.atomic === 'number') validateFinite('atomic', opts.atomic, false);
  else if (typeof opts.atomic !== 'boolean') {
    throw new TypeError('atomic must be a boolean or finite non-negative number');
  }
  if (opts.depth !== undefined && (!Number.isSafeInteger(opts.depth) || opts.depth < 0)) {
    throw new TypeError('depth must be a non-negative safe integer');
  }
  if (opts.awaitWriteFinish) {
    validateFinite('awaitWriteFinish.pollInterval', opts.awaitWriteFinish.pollInterval, true);
    validateFinite(
      'awaitWriteFinish.stabilityThreshold',
      opts.awaitWriteFinish.stabilityThreshold,
      false
    );
  }
}

export interface FSWatcherEventMap {
  [EV.READY]: [];
  [EV.RAW]: Parameters<WatchHandlers['rawEmitter']>;
  [EV.ERROR]: Parameters<WatchHandlers['errHandler']>;
  [EV.ALL]: [event: EventName, ...EmitArgs];
  [EV.ADD]: EmitArgs;
  [EV.CHANGE]: EmitArgs;
  [EV.ADD_DIR]: EmitArgs;
  [EV.UNLINK]: EmitArgs;
  [EV.UNLINK_DIR]: EmitArgs;
}

/** Watches files & directories for changes. */
export class FSWatcher extends EventEmitter<FSWatcherEventMap> {
  options: FSWInstanceOptions;
  /** @internal */
  public readonly lifecycle: LifecycleScope;
  /** @internal */
  public readonly tree: TreeState;
  /** @internal */
  public readonly reconciliation: ReconciliationQueue;
  /** @internal */
  public readonly events: EventPolicy;
  /** @internal */
  public readonly scheduler: Scheduler;
  /** @internal */
  public readonly handler: ObservationEngine;
  /** @internal */
  public readyEmitted = false;
  /** @internal */
  public readonly streams: Set<ReaddirpStream> = new Set();

  get closed(): boolean {
    return this.lifecycle !== undefined && this.lifecycle.state !== 'OPEN';
  }

  #ignoredPaths = new Set<Matcher>();
  #pendingAdds = new Map<string, symbol>();
  #pathMutation = 0;
  #pathBarriers = new Map<string, number>();
  #closePromise?: Promise<void>;
  #userIgnored?: MatchFunction;
  #hasStatIgnored: boolean;
  #ignoredMatchers: MatcherObject[] = [];
  #pathIgnored?: ReturnType<typeof compilePathIgnores>;
  #roots = new Set<string>();
  #rootAncestors = new Map<string, number>();
  #unwatchIgnored?: MatchFunction;
  #readyPending = false;
  #readyScheduled = false;

  constructor(_opts: ChokidarOptions = {}, scheduler: Scheduler = systemScheduler) {
    super();
    if (_opts.backend !== undefined && !WATCH_BACKENDS.has(_opts.backend)) {
      throw new TypeError('backend must be auto, native, native-recursive, or polling');
    }
    this.scheduler = scheduler;
    const awf = _opts.awaitWriteFinish;
    const opts: FSWInstanceOptions = {
      ..._opts,
      persistent: _opts.persistent ?? true,
      ignoreInitial: _opts.ignoreInitial ?? false,
      ignorePermissionErrors: _opts.ignorePermissionErrors ?? false,
      pollingInterval: _opts.pollingInterval ?? _opts.interval ?? 100,
      pollingBinaryInterval: _opts.pollingBinaryInterval ?? _opts.binaryInterval ?? 300,
      interval: 100,
      binaryInterval: 300,
      followSymlinks: _opts.followSymlinks ?? true,
      backend: _opts.backend ?? 'auto',
      usePolling: _opts.usePolling ?? false,
      depth: _opts.depth === Number.POSITIVE_INFINITY ? undefined : _opts.depth,
      backendStrategy: 'native-per-directory',
      backendCapabilities: undefined as never,
      atomic: _opts.atomic ?? true,
      ignored: Object.freeze(_opts.ignored ? arrify(_opts.ignored).map(cloneOwnedMatcher) : []),
      awaitWriteFinish:
        awf === true
          ? DEF_AWF
          : typeof awf === 'object'
            ? Object.freeze({ ...DEF_AWF, ...awf })
            : false,
    };

    if (_opts.usePolling === true || isIBMi) opts.backend = 'polling';
    const envPoll = process.env.CHOKIDAR_USEPOLLING;
    if (envPoll !== undefined) {
      const low = envPoll.toLowerCase();
      const envPolling =
        low === 'false' || low === '0' ? false : low === 'true' || low === '1' ? true : !!low;
      if (envPolling) opts.backend = 'polling';
      else if (opts.backend === 'polling') opts.backend = 'auto';
    }
    if (process.env.CHOKIDAR_INTERVAL !== undefined) {
      opts.pollingInterval = Number(process.env.CHOKIDAR_INTERVAL);
    }
    opts.usePolling = opts.backend === 'polling';
    opts.backendCapabilities = selectBackend(opts);
    opts.backendStrategy = opts.backendCapabilities.kind;
    if (!opts.backendCapabilities.polling) {
      if (!isPositiveFinite(opts.pollingInterval)) opts.pollingInterval = 100;
      if (!isPositiveFinite(opts.pollingBinaryInterval)) opts.pollingBinaryInterval = 300;
    }
    opts.interval = opts.pollingInterval;
    opts.binaryInterval = opts.pollingBinaryInterval;
    if (_opts.atomic === undefined) opts.atomic = !opts.usePolling;
    validateOptions(opts);
    this.options = opts;
    this.lifecycle = new LifecycleScope(
      () => {
        if (this.#readyPending) this.queueReady();
      },
      (error) => {
        if (!this.closed) {
          this.handleError(error instanceof Error ? error : new Error(String(error)));
        }
      }
    );
    this.tree = new TreeState(() => !this.options.backendCapabilities.polling);
    this.reconciliation = new ReconciliationQueue(this.lifecycle);
    this.events = new EventPolicy({
      options: this.options,
      scheduler: this.scheduler,
      lifecycle: this.lifecycle,
      isClosed: () => this.closed,
      capturePathGeneration: () => this.capturePathGeneration(),
      isPathGenerationActive: (path, generation) => this.isPathGenerationActive(path, generation),
      isReady: () => this.readyEmitted,
      isIgnored: (path, stats) => this.isIgnored(path, stats),
      remove: (directory, item) => this.removePath(directory, item),
      handleError: (error) => this.handleError(error),
      publish: (event, args) => this.emitWithAll(event, args as EmitArgs),
    });
    this.handler = new ObservationEngine(this);
    this.#hasStatIgnored = opts.ignored.some((item) => typeof item === 'function');
    Object.freeze(opts);
  }

  private resolveInputPaths(paths_: Path | Path[]): Path[] {
    const paths = unifyPaths(paths_);
    const { cwd } = this.options;
    if (!cwd) return paths;
    return paths.map((p) => {
      if (sp.isAbsolute(p)) return p;
      const joined = sp.join(cwd, p);
      return joined === `.${sp.sep}` ? '.' : joined;
    });
  }

  private ignoredMatcher(matcher: Matcher): Matcher {
    if (typeof matcher === 'string') return logicalPathKey(matcher);
    return isMatcherObject(matcher)
      ? { path: logicalPathKey(matcher.path), recursive: matcher.recursive }
      : matcher;
  }

  private addIgnoredPath(matcher: Matcher): void {
    matcher = this.ignoredMatcher(matcher);
    if (isMatcherObject(matcher)) {
      for (const ignored of this.#ignoredPaths) {
        if (
          isMatcherObject(ignored) &&
          ignored.path === matcher.path &&
          ignored.recursive === matcher.recursive
        ) {
          return;
        }
      }
    }
    this.#ignoredPaths.add(matcher);
    this.#unwatchIgnored = undefined;
  }

  private removeIgnoredPath(matcher: Matcher): void {
    matcher = this.ignoredMatcher(matcher);
    this.#ignoredPaths.delete(matcher);
    if (typeof matcher === 'string') {
      for (const ignored of this.#ignoredPaths) {
        if (isMatcherObject(ignored) && ignored.path === matcher)
          this.#ignoredPaths.delete(ignored);
      }
    }
    this.#unwatchIgnored = undefined;
  }

  /** @internal */
  public capturePathGeneration(): number {
    return this.#pathMutation;
  }

  /** @internal */
  public isPathGenerationActive(path: Path, generation: number): boolean {
    if (this.lifecycle.state !== 'OPEN') return false;
    if (this.#pathBarriers.size === 0) return true;
    const logicalKey = logicalPathKey(path);
    for (const [barrier, barrierGeneration] of this.#pathBarriers) {
      if (barrierGeneration > generation && isSameOrInside(barrier, logicalKey)) return false;
    }
    return true;
  }

  private queueReady(): void {
    if (this.closed || this.readyEmitted) return;
    this.#readyPending = true;
    if (this.lifecycle.tasks.size > 0 || this.#readyScheduled) return;
    this.#readyScheduled = true;
    process.nextTick(() => {
      this.#readyScheduled = false;
      if (this.closed || this.readyEmitted || this.lifecycle.tasks.size > 0) return;
      this.#readyPending = false;
      this.readyEmitted = true;
      this.emit(EV.READY);
    });
  }

  add(paths_: Path | Path[]): FSWatcher {
    if (this.closed) throw new Error('Cannot add paths after FSWatcher.close() has been called');
    const paths = this.resolveInputPaths(paths_);
    for (const path of paths) {
      this.removeIgnoredPath(path);
      this.adjustRootAncestors(path, 1);
    }
    if (!this.readyEmitted) this.#readyPending = true;
    this.lifecycle.track(
      Promise.all(
        paths.map(async (path) => {
          const key = logicalPathKey(path);
          if (this.lifecycle.closers.has(key) || this.#pendingAdds.has(key)) return;
          const pendingToken = Symbol(key);
          const pathGeneration = this.capturePathGeneration();
          this.#pendingAdds.set(key, pendingToken);
          try {
            await this.handler.addRoot(path, true, pathGeneration);
          } finally {
            if (this.#pendingAdds.get(key) === pendingToken) this.#pendingAdds.delete(key);
          }
        })
      )
    );
    if (!this.readyEmitted) this.queueReady();
    return this;
  }

  unwatch(paths_: Path | Path[]): FSWatcher {
    if (this.closed) return this;
    for (const path of this.resolveInputPaths(paths_)) {
      const key = logicalPathKey(path);
      const isDirectory = this.tree.watched.has(key);
      this.#pathBarriers.set(key, ++this.#pathMutation);
      this.adjustRootAncestors(key, -1);
      this.#pendingAdds.delete(key);
      this.events.cancelPath(key);
      this.closePath(key, isDirectory);
      this.addIgnoredPath(key);
      if (isDirectory) this.addIgnoredPath({ path: key, recursive: true });
      this.#unwatchIgnored = undefined;
    }
    return this;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    const closers = this.lifecycle.beginClose();
    this.removeAllListeners();
    this.events.close();
    this.#pendingAdds.clear();
    this.#roots.clear();
    this.#rootAncestors.clear();
    this.streams.forEach((stream) => stream.destroy());
    this.#userIgnored = undefined;
    this.#ignoredMatchers = [];
    this.#pathIgnored = undefined;
    this.#unwatchIgnored = undefined;
    this.readyEmitted = false;
    this.tree.dispose();
    this.#pathBarriers.clear();
    this.streams.clear();
    this.reconciliation.clear();

    return (this.#closePromise = (async () => {
      const closerResults = await Promise.allSettled(closers);
      await this.lifecycle.drain();
      this.lifecycle.finishClose();
      const failed = closerResults.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failed) throw failed.reason;
    })());
  }

  getWatched(): Record<string, string[]> {
    const watchList: Record<string, string[]> = Object.create(null);
    this.tree.watched.forEach((entry) => {
      const key = this.options.cwd ? sp.relative(this.options.cwd, entry.path) : entry.path;
      watchList[key || '.'] = entry.getChildren().sort();
    });
    return watchList;
  }

  /** @internal */
  public emitRaw(...args: Parameters<WatchHandlers['rawEmitter']>): void {
    if (this.closed) return;
    if (
      this.options.backendCapabilities.polling &&
      args[1] &&
      this.matchesIgnoredPath(args[1], false)
    ) {
      return;
    }
    this.emit(EV.RAW, ...args);
  }

  private emitWithAll(event: EventName, args: EmitArgs): void {
    this.emit(event, ...args);
    if (event !== EV.ERROR) this.emit(EV.ALL, event, ...args);
  }

  /** @internal */
  public async emitEvent(event: EventName, path: Path, stats?: Stats): Promise<void> {
    if (!this.closed) await this.events.emit(event, path, stats && numberStats(stats));
  }

  /** @internal */
  public handleError(error: unknown): void {
    if (this.closed) return;
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (
      !isMissingError(normalized) &&
      (!this.options.ignorePermissionErrors || !isPermissionError(normalized))
    ) {
      this.emit(EV.ERROR, normalized);
    }
  }

  /** @internal */
  public hasStatIgnored(): boolean {
    return this.#hasStatIgnored;
  }

  private matchUnwatched(path: Path, stats?: Stats): boolean {
    if (this.#ignoredPaths.size === 0) return false;
    this.#unwatchIgnored ??= compileMatchers([...this.#ignoredPaths]);
    return this.#unwatchIgnored(logicalPathKey(path), stats);
  }

  /** @internal */
  public isIgnored(path: Path, stats?: Stats, scannedFile = false): boolean {
    if (this.options.atomic && DOT_RE.test(path)) return true;
    if (!this.#userIgnored) {
      const predicates: Matcher[] = [];
      for (const item of this.options.ignored) {
        const matcher = normalizeMatcher(item, this.options.cwd);
        if (typeof matcher === 'string')
          this.#ignoredMatchers.push({ path: matcher, recursive: true });
        else if (isMatcherObject(matcher)) this.#ignoredMatchers.push(matcher);
        else predicates.push(matcher);
      }
      this.#userIgnored = compileMatchers(predicates);
    }
    if (this.#userIgnored(path, stats) && !this.isRootAncestor(path, stats)) return true;
    if (
      this.#ignoredMatchers.length &&
      this.matchesIgnoredPath(path, scannedFile, this.isRootAncestor(path, stats))
    ) {
      return true;
    }
    return this.matchUnwatched(path, stats);
  }

  private isRootAncestor(path: Path, stats?: Stats): boolean {
    return !stats?.isFile() && this.#rootAncestors.has(logicalPathKey(path));
  }

  private adjustRootAncestors(path: Path, delta: 1 | -1): void {
    const key = logicalPathKey(path);
    if (delta === 1) {
      if (this.#roots.has(key)) return;
      this.#roots.add(key);
    } else if (!this.#roots.delete(key)) {
      return;
    }
    for (const ancestor of ancestorKeys(path)) {
      const count = (this.#rootAncestors.get(ancestor) ?? 0) + delta;
      if (count > 0) this.#rootAncestors.set(ancestor, count);
      else this.#rootAncestors.delete(ancestor);
    }
  }

  private matchesIgnoredPath(path: string, scannedFile: boolean, ancestor = false): boolean {
    if (this.#ignoredMatchers.length === 0) return false;
    if (!this.#pathIgnored) {
      this.#pathIgnored = compilePathIgnores(this.#ignoredMatchers, this.options.followSymlinks);
      queueMicrotask(() => {
        this.#pathIgnored = undefined;
      });
    }
    return this.#pathIgnored(path, scannedFile, ancestor);
  }

  /** @internal */
  public isRoot(path: Path): boolean {
    return this.#roots.has(logicalPathKey(path));
  }

  /** @internal */
  public isUnwatched(path: Path): boolean {
    return this.matchUnwatched(path);
  }

  /** @internal */
  public createHelper(path: Path): WatchHelper {
    return new WatchHelper(path, this.options.followSymlinks, {
      capturePathGeneration: () => this.capturePathGeneration(),
      isntIgnored: (candidate, stats) => !this.isIgnored(candidate, stats, stats?.isFile()),
    });
  }

  private removeTreeItem(directory: string, item: string): void {
    const entry = this.tree.peekDirectory(directory);
    if (!entry?.remove(item)) return;
    const path = entry.path;
    const shown = sp.basename(entry.spelled) === sp.basename(path) ? entry.spelled : path;
    const generation = this.lifecycle.generation;
    this.lifecycle.track(
      (async () => {
        try {
          await readdir(path);
        } catch (error) {
          if (isMissingError(error) && this.lifecycle.isActive(generation)) {
            this.removePath(sp.dirname(shown), sp.basename(shown));
          }
        }
      })()
    );
  }

  /** @internal */
  public removePath(directory: string, item: string, isDirectory?: boolean): void {
    const path = sp.join(directory, item);
    const logicalKey = logicalPathKey(path);
    isDirectory ??= this.tree.watched.has(logicalKey);

    for (const nested of this.tree.peekDirectory(path)?.getChildren() ?? []) {
      this.removePath(path, nested);
    }

    const wasTracked = this.tree.peekDirectory(directory)?.has(item) ?? false;
    const hadClosers = this.lifecycle.closers.has(logicalKey);
    this.removeTreeItem(directory, item);
    this.tree.deleteSymlink(logicalKey);
    const suppressEvent = this.events.onPathRemoved(path);
    this.tree.watched.delete(logicalKey);
    this.tree.observed.delete(logicalKey);
    if (wasTracked && !suppressEvent && !this.isIgnored(path)) {
      this.emitEvent(isDirectory ? EV.UNLINK_DIR : EV.UNLINK, path);
    }
    this.closePath(path);
    if ((wasTracked || hadClosers) && this.#roots.has(logicalKey)) this.rewatchMissingPath(path);
  }

  /** @internal */
  public rewatchMissingPath(path: Path): void {
    if (this.closed || this.isUnwatched(path)) return;
    this.closePath(path);
    this.lifecycle.track(this.handler.addRoot(path, false, this.capturePathGeneration()));
  }

  private runCloser(closer: () => void | Promise<void>): void {
    try {
      const result = closer();
      if (result instanceof Promise) this.lifecycle.track(result);
    } catch (error) {
      this.lifecycle.track(Promise.reject(error));
    }
  }

  /** @internal */
  public closePath(path: Path, recursive = false): void {
    const logicalKey = logicalPathKey(path);
    const contains = (candidate: string): boolean =>
      candidate === logicalKey || (recursive && isStrictlyInside(logicalKey, candidate));

    for (const key of [...this.lifecycle.closers.keys()].filter(contains)) {
      for (const closer of this.lifecycle.takeClosers(key)) this.runCloser(closer);
    }
    if (recursive) {
      for (const [key, entry] of this.tree.watched) {
        if (!contains(key)) continue;
        entry.dispose();
        this.tree.watched.delete(key);
      }
      for (const key of this.tree.observed.keys())
        if (contains(key)) this.tree.observed.delete(key);
      this.tree.deleteSymlinksWhere(contains);
      this.events.cancelWhere(contains);
      this.reconciliation.forgetPending(
        (scope, candidate) => contains(scope) || contains(candidate)
      );
      for (const key of this.#pendingAdds.keys()) if (contains(key)) this.#pendingAdds.delete(key);
    }
    this.removeTreeItem(sp.dirname(logicalKey), sp.basename(logicalKey));
  }

  /** @internal */
  public addPathCloser(path: Path, closer: () => void | Promise<void>): void {
    if (!closer) return;
    if (this.closed || this.isUnwatched(path)) this.runCloser(closer);
    else this.lifecycle.addCloser(logicalPathKey(path), closer);
  }

  /** @internal */
  public createScanStream(root: Path, opts?: ScanStreamOptions): ReaddirpStream | undefined {
    if (this.closed) return;
    const stream = new NoFollowScanStream({
      type: EV.ALL,
      alwaysStat: true,
      lstat: true,
      depth: 0,
      ...opts,
      root,
    });
    this.streams.add(stream);
    const finalize = () => this.streams.delete(stream);
    stream.once('close', finalize);
    stream.once('end', finalize);
    stream.once(EV.ERROR, finalize);
    return stream;
  }
}

export function watch(paths: string | string[], options: ChokidarOptions = {}): FSWatcher {
  const watcher = new FSWatcher(options);
  watcher.add(paths);
  return watcher;
}

export default { watch: watch as typeof watch, FSWatcher: FSWatcher as typeof FSWatcher };
