import { constants, type Stats } from 'node:fs';
import { access, realpath as fsrealpath, lstat, readlink, stat } from 'node:fs/promises';
import * as sp from 'node:path';
import type { EntryInfo, ReaddirpStream } from 'readdirp';
import {
  backendNow,
  isMissingObservation,
  setFsWatchListener,
  setPollingListener,
  subscribeRecursiveNative,
} from './backend.js';
import type { WatchHelper } from './runtime.js';
import {
  type BackendResourceKey,
  type BackendSubscription,
  type BackendTrigger,
  errorCode,
  EVENTS,
  isMacos,
  isMissingError,
  isStrictlyInside,
  isWindows,
  logicalPathKey,
  type NativeTrigger,
  numberStats,
  type Path,
  type SchedulerTimer,
  type StatIdentity,
  statIdentity,
} from './runtime.js';
import {
  type DirEntry,
  type PathCloser,
  resolveRecursiveCandidate,
  type WatcherContext,
} from './tree.js';

const EV = EVENTS;
const RECURSIVE_TRIGGER_BUFFER_LIMIT = 1024;
const MAX_INITIAL_OVERFLOW_RESCANS = 4;
const MAX_ROOT_RETRIES = 16;
const MAX_NATIVE_RESUBSCRIBES = 3;
const FALLBACK_SUBSCRIBE_CONCURRENCY = 16;

type AddPathOutcome = 'complete' | 'watch-parent' | 'retry-root';
type MappedFileSnapshot = Stats | false;
type DirectoryWatchOutcome = PathCloser | 'retry-root' | undefined;
type ExactCandidate = { onRootMissing?: () => void };
const EXACT_CANDIDATE: ExactCandidate = Object.freeze({});

const sameName = (a: string, b: string): boolean =>
  isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;

function composeClosers(...closers: Array<PathCloser | undefined>): PathCloser | undefined {
  const list = closers.filter((c): c is PathCloser => c !== undefined);
  if (list.length === 0) return;
  if (list.length === 1) return list[0];
  return async () => {
    await Promise.allSettled(list.map((c) => c()));
  };
}

async function statFollowed(path: string, follow: boolean): Promise<Stats> {
  const s = await lstat(path);
  return s.isSymbolicLink() && follow ? stat(path) : s;
}

class NativeRetryController {
  private subscription?: BackendSubscription;
  private resubscribes = 0;
  private closed = false;

  get active(): boolean {
    return !this.closed;
  }
  get hasSubscription(): boolean {
    return !this.closed && this.subscription !== undefined;
  }
  start(open: () => BackendSubscription | undefined): boolean {
    this.subscription = open();
    this.resubscribes = 0;
    return this.subscription !== undefined;
  }
  onEvent(): void {
    this.resubscribes = 0;
  }
  onFailure(open: () => BackendSubscription | undefined, isActive: () => boolean): boolean {
    if (this.closed || !this.subscription) return false;
    this.subscription = undefined;
    if (!isActive()) return false;
    if (this.resubscribes < MAX_NATIVE_RESUBSCRIBES) {
      this.resubscribes += 1;
      this.subscription = open();
    }
    return true;
  }
  close(): void | Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sub = this.subscription;
    this.subscription = undefined;
    return sub?.close();
  }
}

class ReplayBuffer<T> {
  readonly entries: T[] = [];
  overflow?: T;
  private readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  push(value: T): void {
    if (this.entries.length < this.limit && this.overflow === undefined) this.entries.push(value);
    else this.overflow = value;
  }
  clear(): void {
    this.entries.length = 0;
    this.overflow = undefined;
  }
}

type DirectoryInitPhase = 'scanning' | 'replaying' | 'live' | 'recovering' | 'closed';
type ReplayOutcome<T> =
  | { kind: 'live' }
  | { kind: 'deferred-overflow'; overflow: T }
  | { kind: 'inactive' };

class DirectoryInitSession<T> {
  phase: DirectoryInitPhase = 'scanning';
  readonly buffer: ReplayBuffer<T> = new ReplayBuffer<T>(RECURSIVE_TRIGGER_BUFFER_LIMIT);
  deferredFailure?: { error: unknown };

  get acceptsTrigger(): boolean {
    return this.phase !== 'recovering' && this.phase !== 'closed';
  }
  get isInitializing(): boolean {
    return this.phase === 'scanning' || this.phase === 'replaying';
  }
  beginRecovery(error: unknown): 'immediate' | 'deferred' | undefined {
    if (!this.acceptsTrigger) return;
    const wasLive = this.phase === 'live';
    this.phase = 'recovering';
    this.deferredFailure = { error };
    return wasLive ? 'immediate' : 'deferred';
  }
  async replayAndGoLive(
    isActive: () => boolean,
    onOverflow: (overflow: T) => Promise<void>,
    onEntry: (entry: T) => Promise<void>
  ): Promise<ReplayOutcome<T>> {
    if (this.phase !== 'scanning') return { kind: 'inactive' };
    this.phase = 'replaying';
    let index = 0;
    let overflowRescans = 0;
    let deferredOverflow: T | undefined;
    try {
      while (this.phase === 'replaying' && isActive()) {
        if (this.buffer.overflow !== undefined) {
          const overflow = this.buffer.overflow;
          this.buffer.clear();
          index = 0;
          if (++overflowRescans > MAX_INITIAL_OVERFLOW_RESCANS) {
            deferredOverflow = overflow;
            break;
          }
          await onOverflow(overflow);
          continue;
        }
        if (index >= this.buffer.entries.length) break;
        await onEntry(this.buffer.entries[index++]);
      }
      if (this.phase === 'replaying' && isActive()) {
        this.phase = 'live';
        return deferredOverflow !== undefined
          ? { kind: 'deferred-overflow', overflow: deferredOverflow }
          : { kind: 'live' };
      }
      return { kind: 'inactive' };
    } finally {
      this.buffer.clear();
    }
  }
  close(): boolean {
    if (this.phase === 'closed') return false;
    this.phase = 'closed';
    this.buffer.clear();
    return true;
  }
}

function recoveryTrigger(resource: string): NativeTrigger {
  return {
    kind: 'native',
    resource: resource as BackendResourceKey,
    rawEvent: EV.CHANGE,
    relativePath: null,
    sequence: Number.MAX_SAFE_INTEGER,
    observedAt: backendNow(),
  };
}

async function isReadable(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function readLinkOrReplacement(path: string): Promise<string | Stats> {
  try {
    return await readlink(path);
  } catch (error) {
    if (errorCode(error) !== 'EINVAL') throw error;
    const current = await lstat(path);
    if (current.isSymbolicLink()) throw error;
    return current;
  }
}

/** Compact per-directory file identity snapshot used only while initializing. */
export class ListedFileSnapshots {
  private mode: 'empty' | 'compact' | 'map' = 'empty';
  private names: string[] = [];
  private values?: Float64Array;
  private count = 0;
  private map?: Map<string, StatIdentity>;

  hasListing(): boolean {
    return this.mode !== 'empty';
  }

  append(item: string, stats: Stats): void {
    const { size, mtimeMs, ino, mode } = statIdentity(stats);
    if (this.mode === 'map') {
      this.map!.set(item, { size, mtimeMs, ino, mode });
      return;
    }
    const offset = this.count * 4;
    let values = this.values;
    if (!values) values = this.values = new Float64Array(64);
    else if (offset >= values.length) {
      const next = new Float64Array(values.length * 2);
      next.set(values);
      values = this.values = next;
    }
    this.names.push(item);
    values[offset] = size;
    values[offset + 1] = mtimeMs;
    values[offset + 2] = ino;
    values[offset + 3] = mode;
    this.count += 1;
    this.mode = 'compact';
  }

  prepareRescan(): void {
    if (this.mode === 'map') return;
    const map = new Map<string, StatIdentity>();
    if (this.values) {
      for (let i = 0; i < this.count; i++) {
        const off = i * 4;
        map.set(this.names[i], {
          size: this.values[off],
          mtimeMs: this.values[off + 1],
          ino: this.values[off + 2],
          mode: this.values[off + 3],
        });
      }
    }
    this.names.length = 0;
    this.values = undefined;
    this.count = 0;
    this.map = map;
    this.mode = 'map';
  }

  update(
    item: string,
    size: number,
    mtimeMs: number,
    ino: number,
    mode: number
  ): StatIdentity | undefined {
    if (this.mode !== 'map') this.prepareRescan();
    const before = this.map!.get(item);
    this.map!.set(item, { size, mtimeMs, ino, mode });
    return before;
  }

  delete(item: string): void {
    if (this.mode === 'map') this.map!.delete(item);
  }

  prune(current: Set<string>): void {
    if (this.mode !== 'map') return;
    for (const item of this.map!.keys()) if (!current.has(item)) this.map!.delete(item);
  }

  keys(): IterableIterator<string> {
    return this.mode === 'map' ? this.map!.keys() : this.names.values();
  }

  clear(): void {
    this.names.length = 0;
    this.values = undefined;
    this.count = 0;
    this.map?.clear();
    this.map = undefined;
    this.mode = 'empty';
  }
}

function sameMappedFileSnapshot(left: MappedFileSnapshot, right: MappedFileSnapshot): boolean {
  if (left === false || right === false) return left === right;
  return (
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.ino === right.ino &&
    left.mode === right.mode
  );
}

type ScanOutcome = { complete: boolean; error?: unknown; failures: unknown[] };
type RecursiveRescan = { seen: Set<string>; directories: string[]; complete: boolean };

function consumeDirectoryStream(
  stream: ReaddirpStream,
  onEntry: (entry: EntryInfo) => void | Promise<void>
): Promise<ScanOutcome> {
  const tasks: Promise<void>[] = [];
  stream.on('data', (entry) => {
    if (entry.stats) entry.stats = numberStats(entry.stats);
    let result: void | Promise<void>;
    try {
      result = onEntry(entry);
    } catch (error) {
      result = Promise.reject(error);
    }
    if (result) tasks.push(Promise.resolve(result));
  });
  return new Promise<{ complete: boolean; error?: unknown }>((resolve) => {
    stream.once('end', () => resolve({ complete: true }));
    stream.once('close', () => resolve({ complete: false }));
    stream.once(EV.ERROR, (error) => resolve({ complete: false, error }));
  }).then(async ({ complete, error }) => {
    const failures = (await Promise.allSettled(tasks))
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason);
    return { complete: complete && failures.length === 0, error, failures };
  });
}

const binaryExtensions = new Set(
  `3dm 3ds 3g2 3gp 7z a aac adp afdesign afphoto afpub ai aif aiff alz ape apk appimage ar arj asf au avi bak baml bh bin bk bmp btif bz2 bzip2 cab caf cgm class cmx cpio cr2 cur dat dcm deb dex djvu dll dmg dng doc docm docx dot dotm dra ds_store dsk dts dtshd dvb dwg dxf ecelp4800 ecelp7470 ecelp9600 egg eol eot epub exe f4v fbs fh fla flac flatpak fli flv fpx fst fvt g3 gh gif graffle gz gzip h261 h263 h264 icns ico ief img ipa iso jar jpeg jpg jpgv jpm jxr key ktx lha lib lvp lz lzh lzma lzo m3u m4a m4v mar mdi mht mid midi mj2 mka mkv mmr mng mobi mov movie mp3 mp4 mp4a mpeg mpg mpga mxu nef npx numbers nupkg o odp ods odt oga ogg ogv otf ott pages pbm pcx pdb pdf pea pgm pic png pnm pot potm potx ppa ppam ppm pps ppsm ppsx ppt pptm pptx psd pya pyc pyo pyv qt rar ras raw resources rgb rip rlc rmf rmvb rpm rtf rz s3m s7z scpt sgi shar snap sil sketch slk smv snk so stl suo sub swf tar tbz tbz2 tga tgz thmx tif tiff tlz ttc ttf txz udf uvh uvi uvm uvp uvs uvu viv vob war wav wax wbmp wdp weba webm webp whl wim wm wma wmv wmx woff woff2 wrm wvx xbm xif xla xlam xls xlsb xlsm xlsx xlt xltm xltx xm xmind xpi xpm xwd xz z zip zipx`.split(
    ' '
  )
);
const isBinaryPath = (filePath: string) =>
  binaryExtensions.has(sp.extname(filePath).slice(1).toLowerCase());

/** The only scanner, subscriber, and filesystem transition engine. */
export class ObservationEngine {
  fsw: WatcherContext;
  reportError: (error: unknown) => void;

  constructor(fsW: WatcherContext) {
    this.fsw = fsW;
    this.reportError = (error) => fsW.handleError(error);
  }

  subscribePath(
    path: string,
    listener: (
      path: string,
      newStats: Stats | undefined,
      trigger: BackendTrigger
    ) => void | Promise<void>,
    initialStats?: Stats,
    mapRelative = false,
    queueScope: string = path,
    initialPollDelay?: number
  ): PathCloser | undefined {
    const opts = this.fsw.options;
    const absolutePath = sp.resolve(path);
    const generation = this.fsw.lifecycle.generation;
    const enqueue = (isActive: () => boolean) => (trigger: BackendTrigger) => {
      void this.reconcileBackendTrigger(
        path,
        mapRelative,
        trigger,
        (candidate) => {
          if (!isActive()) return;
          const stats =
            trigger.kind === 'poll' && !isMissingObservation(trigger.current)
              ? trigger.current
              : undefined;
          return listener(candidate, stats, trigger);
        },
        isActive,
        true,
        queueScope
      );
    };

    if (opts.backendCapabilities.polling) {
      let active = true;
      const isActive = () => active && this.fsw.lifecycle.isActive(generation);
      const interval =
        opts.pollingInterval !== opts.pollingBinaryInterval && isBinaryPath(sp.basename(path))
          ? opts.pollingBinaryInterval
          : opts.pollingInterval;
      const subscription = setPollingListener(
        path,
        absolutePath,
        {
          interval,
          persistent: opts.persistent,
          followSymlinks: opts.followSymlinks,
          initialDelay: initialPollDelay,
        },
        this.fsw.scheduler,
        {
          publish: enqueue(isActive),
          errHandler: this.reportError,
          rawEmitter: (...args) => this.fsw.emitRaw(...args),
        },
        initialStats,
        this.fsw.lifecycle.abortController.signal
      );
      if (!subscription) return;
      return () => {
        if (!active) return;
        active = false;
        return subscription.close();
      };
    }

    const controller = new NativeRetryController();
    const isActive = () => controller.active && this.fsw.lifecycle.isActive(generation);
    const publish = enqueue(isActive);
    const openNative = (): BackendSubscription | undefined =>
      setFsWatchListener(
        path,
        absolutePath,
        { persistent: opts.persistent },
        {
          publish: (trigger) => {
            controller.onEvent();
            publish(trigger);
          },
          errHandler: this.reportError,
          rawEmitter: (event, name, details) => {
            if (
              queueScope !== path &&
              name !== null &&
              sp.relative(queueScope, sp.resolve(path, name)) !== ''
            ) {
              return;
            }
            this.fsw.emitRaw(event, name, details);
          },
          failure: () => {
            if (controller.onFailure(openNative, isActive)) publish(recoveryTrigger(absolutePath));
          },
        },
        this.fsw.lifecycle.abortController.signal
      );
    if (!controller.start(openNative)) return;
    return () => controller.close();
  }

  subscribeMappedFile(
    logicalPath: string,
    targetPath: string,
    helper: WatchHelper,
    depth: number,
    useExactFallback: boolean = isMacos
  ): PathCloser | undefined {
    if (this.fsw.options.backendCapabilities.polling) return;
    const targetDirectory = sp.dirname(targetPath);
    const targetKey = logicalPathKey(targetPath);
    const logicalParent = sp.dirname(logicalPath);
    const generation = this.fsw.lifecycle.generation;
    const directoryController = new NativeRetryController();
    let exact: BackendSubscription | undefined;
    let pendingEcho: { snapshot?: MappedFileSnapshot } | undefined;
    let closed = false;
    const isActive = () =>
      !closed &&
      this.fsw.lifecycle.isActive(generation) &&
      this.isHelperActive(helper, logicalPath);
    const matchesTarget = (relativePath: string | null): boolean =>
      relativePath === null ||
      sameName(
        logicalPathKey(
          sp.isAbsolute(relativePath) ? relativePath : sp.resolve(targetDirectory, relativePath)
        ),
        targetKey
      );
    const publish = (source: 'directory' | 'exact', trigger: BackendTrigger): void => {
      if (trigger.kind !== 'native' || !matchesTarget(trigger.relativePath) || !isActive()) return;
      let awaitingEcho: { snapshot?: MappedFileSnapshot } | undefined;
      let recordEcho: { snapshot?: MappedFileSnapshot } | undefined;
      if (source === 'directory') {
        if (exact) {
          const prev = exact;
          exact = undefined;
          void prev.close();
        } else if (pendingEcho) {
          awaitingEcho = pendingEcho;
          pendingEcho = undefined;
        }
      } else {
        if (!exact) return;
        const prev = exact;
        exact = undefined;
        if (directoryController.hasSubscription) pendingEcho = recordEcho = {};
        void prev.close();
      }
      void this.reconcileBackendTrigger(
        targetDirectory,
        true,
        trigger,
        async () => {
          if (awaitingEcho?.snapshot !== undefined) {
            const current = await this.mappedFileSnapshot(targetPath);
            if (current !== undefined && sameMappedFileSnapshot(awaitingEcho.snapshot, current)) {
              return;
            }
          }
          await this.reconcileNativeTrigger(
            logicalParent,
            helper,
            trigger,
            logicalPath,
            depth - 1,
            EXACT_CANDIDATE
          );
          if (recordEcho) recordEcho.snapshot = await this.mappedFileSnapshot(targetPath);
        },
        isActive,
        false,
        logicalPath
      );
    };
    const open = (source: 'directory' | 'exact'): BackendSubscription | undefined => {
      const watchPath = source === 'directory' ? targetDirectory : targetPath;
      return setFsWatchListener(
        watchPath,
        sp.resolve(watchPath),
        { persistent: this.fsw.options.persistent },
        {
          publish: (trigger) => {
            if (source === 'directory') directoryController.onEvent();
            publish(source, trigger);
          },
          errHandler: this.reportError,
          rawEmitter: (event, relativePath) => {
            if ((source === 'directory' || exact) && matchesTarget(relativePath) && isActive()) {
              this.fsw.emitRaw(event, relativePath, { watchedPath: logicalPath });
            }
          },
          failure: () => {
            if (source === 'exact') {
              exact = undefined;
              return;
            }
            if (directoryController.onFailure(() => open('directory'), isActive)) {
              publish('directory', recoveryTrigger(sp.resolve(targetDirectory)));
            }
          },
        },
        this.fsw.lifecycle.abortController.signal
      );
    };
    const hasDirectory = directoryController.start(() => open('directory'));
    exact = useExactFallback ? open('exact') : undefined;
    if (!hasDirectory && !exact) return;
    return async () => {
      if (closed) return;
      closed = true;
      const prevExact = exact;
      exact = undefined;
      pendingEcho = undefined;
      await Promise.allSettled([directoryController.close(), prevExact?.close()]);
    };
  }

  private async mappedFileSnapshot(path: string): Promise<MappedFileSnapshot | undefined> {
    try {
      return await lstat(path);
    } catch (error) {
      if (isMissingError(error)) return false;
      this.reportError(error);
      return;
    }
  }

  watchSymlinkDeletion(path: string, force = false): (() => void) | undefined {
    if ((!isMacos && !force) || this.fsw.options.backendCapabilities.polling) return;
    const fsw = this.fsw;
    const generation = fsw.lifecycle.generation;
    const directory = sp.dirname(path);
    const basename = sp.basename(path);
    let active = true;
    let timer: SchedulerTimer | undefined;
    const schedule = () => {
      timer = fsw.scheduler.setTimeout(() => {
        timer = undefined;
        void (async () => {
          try {
            await lstat(path);
          } catch (error) {
            if (!active || !fsw.lifecycle.isActive(generation)) return;
            if (isMissingError(error)) {
              active = false;
              fsw.removePath(directory, basename);
              return;
            }
            this.reportError(error);
          }
          if (active && fsw.lifecycle.isActive(generation)) schedule();
        })();
      }, fsw.options.pollingInterval);
      if (!fsw.options.persistent) timer.unref();
    };
    schedule();
    return () => {
      if (!active) return;
      active = false;
      fsw.scheduler.clearTimeout(timer);
      timer = undefined;
    };
  }

  reconcileBackendTrigger(
    scope: string,
    mapRelative: boolean,
    trigger: BackendTrigger,
    reconcile: (candidate: string) => void | Promise<void>,
    isActive: () => boolean = () => true,
    coalesce = true,
    queueScope: string = scope
  ): Promise<void> {
    let candidate = scope;
    if (mapRelative && trigger.kind === 'native' && trigger.relativePath !== null) {
      const resolved = resolveRecursiveCandidate(scope, trigger.relativePath);
      if (!resolved) {
        this.reportError(
          new Error(`Watcher reported a path outside its root: ${trigger.relativePath}`)
        );
        return Promise.resolve();
      }
      candidate = resolved;
    }
    if (!isActive() || this.fsw.isUnwatched(candidate)) return Promise.resolve();
    const candidateKey = logicalPathKey(candidate);
    return this.fsw.reconciliation.enqueue(
      logicalPathKey(queueScope),
      async () => {
        if (!isActive() || this.fsw.isUnwatched(candidateKey)) return;
        await reconcile(candidate);
      },
      coalesce ? candidateKey : false
    );
  }

  handleFile(
    file: Path,
    stats: Stats,
    initialAdd: boolean,
    watchResource = true,
    trigger?: NativeTrigger,
    initialRecursive = false,
    retainObservation = false,
    priorWh?: WatchHelper,
    depth = 0
  ): PathCloser | undefined {
    if (this.fsw.closed) return;
    const dirname = sp.dirname(file);
    const basename = sp.basename(file);
    const parent = this.fsw.tree.getDirectory(dirname);
    if (parent.has(basename)) return;

    let closer: PathCloser | undefined;
    if (watchResource && this.fsw.options.backendCapabilities.polling) {
      const pathGeneration = this.fsw.capturePathGeneration();
      const isActive = () => this.fsw.isPathGenerationActive(file, pathGeneration);
      closer = this.subscribePath(
        file,
        async (_path, current) => {
          if (!current || current.mtimeMs === 0) {
            try {
              current = await (this.fsw.options.followSymlinks ? stat : lstat)(file);
            } catch (error) {
              if (!isActive()) return;
              if (isMissingError(error)) this.fsw.removePath(dirname, basename);
              else this.reportError(error);
              return;
            }
          }
          if (!isActive() || !parent.has(basename)) return;
          if (this.fsw.isIgnored(file) || this.fsw.isIgnored(file, current)) {
            this.fsw.removePath(dirname, basename);
            return;
          }
          if (!current.isDirectory()) {
            this.fsw.emitEvent(EV.CHANGE, file, current);
            this.fsw.tree.recordObserved(file, current, 'change');
            return;
          }
          const key = logicalPathKey(file);
          if (this.fsw.tree.watched.has(key)) return;
          const wasSymlink = this.fsw.tree.symlinkPaths.has(key);
          const isRoot = this.fsw.isRoot(file);
          this.fsw.removePath(dirname, basename);
          if (wasSymlink && !isRoot && isActive()) {
            const linkHelper = priorWh?.fork(file);
            if (linkHelper) linkHelper.observationTrigger = undefined;
            await this.addPathOnce(file, false, linkHelper, depth);
          }
        },
        stats,
        false,
        file,
        !initialAdd &&
          !this.fsw.options.awaitWriteFinish &&
          stats.isFile() &&
          statIdentity(stats).size === 0
          ? 4
          : undefined
      );
    }
    parent.add(basename);
    this.fsw.tree.recordObserved(file, stats, 'add', trigger, initialRecursive, retainObservation);
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !this.fsw.isIgnored(file, stats)) {
      this.fsw.emitEvent(EV.ADD, file, stats);
    }
    return closer;
  }

  async handleSymlink(
    entry: EntryInfo,
    directory: string,
    path: Path,
    item: string,
    initialAdd: boolean,
    wh?: WatchHelper
  ): Promise<boolean | undefined> {
    if (this.fsw.closed || (wh && !this.isHelperActive(wh, path))) return;
    const full = logicalPathKey(entry.fullPath);
    const dir = this.fsw.tree.getDirectory(directory);
    if (!this.fsw.options.followSymlinks) {
      let linkPath: string | Stats;
      try {
        linkPath = await readLinkOrReplacement(path);
      } catch (error) {
        if (!isMissingError(error) && (!wh || this.isHelperActive(wh, path))) {
          this.reportError(error);
        }
        return true;
      }
      if (this.fsw.closed || (wh && !this.isHelperActive(wh, path))) return true;
      if (typeof linkPath !== 'string') {
        if (!dir.has(item)) return false;
        const isRoot = this.fsw.isRoot(path);
        this.fsw.removePath(directory, item);
        return isRoot;
      }
      if (dir.has(item)) {
        if (this.fsw.tree.symlinkPaths.get(full) !== linkPath) {
          this.fsw.tree.symlinkPaths.set(full, linkPath);
          this.fsw.emitEvent(EV.CHANGE, path, entry.stats);
        }
      } else {
        dir.add(item);
        this.fsw.tree.symlinkPaths.set(full, linkPath);
        this.fsw.tree.recordObserved(
          path,
          entry.stats!,
          'add',
          wh?.observationTrigger,
          initialAdd && Boolean(wh?.recursiveRoot)
        );
        if (!(initialAdd && this.fsw.options.ignoreInitial)) {
          this.fsw.emitEvent(EV.ADD, path, entry.stats);
        }
      }
      return true;
    }
    if (this.fsw.tree.symlinkPaths.has(full) || this.fsw.tree.resolvingSymlinks.has(full)) {
      return true;
    }
    this.fsw.tree.resolvingSymlinks.add(full);
  }

  readDirectory(
    directory: string,
    initialAdd: boolean,
    wh: WatchHelper,
    target: Path | undefined,
    dir: Path,
    depth: number,
    listed?: ListedFileSnapshots
  ): Promise<void> | undefined {
    if (!this.isHelperActive(wh, directory)) return;
    directory = sp.join(directory, '');
    const directoryKey = logicalPathKey(directory);
    const previous = this.fsw.tree.getDirectory(wh.watchPath);
    const current = new Set<string>();
    const rescan = listed !== undefined && listed.hasListing();
    if (rescan) listed.prepareRescan();

    const filterEntry = (entry: EntryInfo) =>
      (target === undefined || entry.path === target) && wh.filterEntry(entry);
    const stream = this.fsw.createScanStream(directory, {
      preFilter: target === undefined ? undefined : (entry) => entry.path === target,
      fileFilter: filterEntry,
      directoryFilter: filterEntry,
    });
    if (!stream) return;

    const scan = consumeDirectoryStream(stream, (entry) => {
      if (!this.isHelperActive(wh, directory) || !entry.stats) return;
      const stats = entry.stats;
      const item = entry.path;
      let path = sp.join(directory, item);
      if (!this.isHelperActive(wh, path)) return;
      current.add(item);

      const replacedFile =
        this.fsw.options.backendCapabilities.polling &&
        target === undefined &&
        stats.isDirectory() &&
        previous.has(item) &&
        !this.fsw.tree.watched.has(logicalPathKey(path));
      if (replacedFile) this.fsw.removePath(directory, item);
      const shouldAdd = replacedFile || target !== undefined || !previous.has(item);

      if (target === undefined && !stats.isSymbolicLink() && !stats.isDirectory()) {
        if (listed) {
          if (rescan) {
            const { size, mtimeMs, ino, mode } = statIdentity(stats);
            const before = listed.update(item, size, mtimeMs, ino, mode);
            if (
              !shouldAdd &&
              before &&
              (before.size !== size ||
                before.mtimeMs !== mtimeMs ||
                before.ino !== ino ||
                before.mode !== mode)
            ) {
              path = sp.join(dir, sp.relative(dir, path));
              if (!this.fsw.tree.matchesObserved(path, stats)) {
                this.fsw.tree.recordObserved(path, stats, 'change', undefined, false, true);
                this.fsw.emitEvent(EV.CHANGE, path, stats);
              }
            }
          } else {
            listed.append(item, stats);
          }
        }
        if (!shouldAdd) return;
        path = sp.join(dir, sp.relative(dir, path));
        const closer = this.handleFile(
          path,
          stats,
          initialAdd,
          !wh.recursiveRoot,
          wh.observationTrigger,
          initialAdd && Boolean(wh.recursiveRoot),
          false,
          wh,
          depth + 1
        );
        if (closer) this.fsw.addPathCloser(path, closer);
        return;
      }

      if (rescan) listed.delete(item);
      return (async () => {
        let resolvingKey: string | undefined;
        if (stats.isSymbolicLink()) {
          if (await this.handleSymlink(entry, directory, path, item, initialAdd, wh)) return;
          resolvingKey = logicalPathKey(entry.fullPath);
        }
        try {
          if (!this.isHelperActive(wh, path)) return;
          if (shouldAdd || !previous.has(item)) {
            await this.addPathOnce(sp.join(dir, sp.relative(dir, path)), initialAdd, wh, depth + 1);
          }
        } finally {
          if (resolvingKey) this.fsw.tree.resolvingSymlinks.delete(resolvingKey);
        }
      })();
    });

    return scan.then(async ({ complete, error, failures }) => {
      if (rescan) listed.prune(current);
      failures.forEach(this.reportError);
      if (error) {
        if (isMissingError(error) && this.isHelperActive(wh, directory)) {
          const affected = target ? sp.join(directory, target) : directory;
          let disappeared = false;
          let becameNonDir = false;
          try {
            const currentStats = target ? await lstat(affected) : await stat(affected);
            becameNonDir = !target && !currentStats.isDirectory();
          } catch (stateError) {
            if (isMissingError(stateError)) disappeared = true;
            else this.reportError(stateError);
          }
          if (target) {
            if (disappeared && previous.has(target)) this.fsw.removePath(directory, target);
          } else if ((disappeared || becameNonDir) && this.fsw.tree.watched.has(directoryKey)) {
            this.fsw.removePath(sp.dirname(directory), sp.basename(directory), true);
            if (becameNonDir) await this.addPathOnce(directory, false, wh, depth);
          }
        } else {
          this.reportError(error);
        }
      }
      if (!complete || !this.isHelperActive(wh, directory)) return;
      await Promise.all(
        previous
          .getChildren()
          .filter((item) => (target === undefined || item === target) && !current.has(item))
          .map((item) => this.removeIfMissing(wh, directory, item, previous))
      );
    });
  }

  private async removeIfMissing(
    wh: WatchHelper,
    directory: string,
    item: string,
    entry: DirEntry
  ): Promise<void> {
    const path = sp.join(directory, item);
    if (!this.isHelperActive(wh, path)) return;
    try {
      const stats = await lstat(path);
      if (!this.fsw.isIgnored(path, stats)) return;
    } catch (error) {
      if (!isMissingError(error)) return;
    }
    if (this.isHelperActive(wh, path) && entry.has(item)) this.fsw.removePath(directory, item);
  }

  scanRecursiveTree(
    dir: string,
    initialAdd: boolean,
    wh: WatchHelper,
    baseDepth: number,
    rescan?: RecursiveRescan
  ): Promise<void> | undefined {
    if (!this.isHelperActive(wh, dir)) return;
    const fsw = this.fsw;
    const maxDepth = fsw.options.depth;
    const stream = fsw.createScanStream(dir, {
      fileFilter: (entry) => wh.filterEntry(entry),
      directoryFilter: (entry) => !entry.stats?.isSymbolicLink() && wh.filterEntry(entry),
      depth: maxDepth === undefined ? undefined : maxDepth - baseDepth,
    });
    if (!stream) return;

    return consumeDirectoryStream(stream, (entry) => {
      if (!this.isHelperActive(wh, dir) || !entry.stats) return;
      const stats = entry.stats;
      const path = sp.join(dir, entry.path);
      if (!this.isHelperActive(wh, path)) return;
      const directory = sp.dirname(path);
      const item = sp.basename(path);
      if (rescan) {
        rescan.seen.add(logicalPathKey(path));
        if (stats.isDirectory()) rescan.directories.push(path);
      }
      if (stats.isSymbolicLink()) {
        return (async () => {
          if (await this.handleSymlink(entry, directory, path, item, initialAdd, wh)) return;
          const full = logicalPathKey(entry.fullPath);
          try {
            if (!this.isHelperActive(wh, path)) return;
            const linkHelper = wh.fork(path);
            await this.populateAncestry(linkHelper, dir, directory);
            if (!this.isHelperActive(linkHelper, path)) return;
            await this.addPathOnce(
              path,
              initialAdd,
              linkHelper,
              baseDepth + entry.path.split(/[/\\]/).length
            );
          } finally {
            fsw.tree.resolvingSymlinks.delete(full);
          }
        })();
      }
      const parent = fsw.tree.getDirectory(directory);
      if (parent.has(item)) {
        if (rescan && stats.isFile() && fsw.tree.changedSinceObserved(path, stats)) {
          fsw.tree.recordObserved(path, stats, 'change', undefined, false, true);
          fsw.emitEvent(EV.CHANGE, path, stats);
        }
        return;
      }
      parent.add(item);
      const isDirectory = stats.isDirectory();
      if (isDirectory) fsw.tree.getDirectory(path);
      fsw.tree.recordObserved(path, stats, 'add', wh.observationTrigger, initialAdd);
      if (!(initialAdd && fsw.options.ignoreInitial)) {
        fsw.emitEvent(isDirectory ? EV.ADD_DIR : EV.ADD, path, stats);
      }
    }).then((outcome) => {
      if (outcome.error) this.reportError(outcome.error);
      outcome.failures.forEach(this.reportError);
      if (rescan) rescan.complete = outcome.complete;
    });
  }

  async rescanRecursiveTree(dir: string, wh: WatchHelper, baseDepth: number): Promise<void> {
    const rescan: RecursiveRescan = { seen: new Set(), directories: [dir], complete: false };
    await this.scanRecursiveTree(dir, false, wh, baseDepth, rescan);
    if (!rescan.complete || !this.isHelperActive(wh, dir)) return;
    const missing: string[] = [];
    for (const directory of rescan.directories) {
      for (const item of this.fsw.tree.peekDirectory(directory)?.getChildren() ?? []) {
        const path = sp.join(directory, item);
        if (!rescan.seen.has(logicalPathKey(path))) missing.push(path);
      }
    }
    missing.sort((a, b) => a.length - b.length);
    for (const path of missing) {
      const entry = this.fsw.tree.peekDirectory(sp.dirname(path));
      if (entry?.has(sp.basename(path))) {
        await this.removeIfMissing(wh, sp.dirname(path), sp.basename(path), entry);
      }
    }
  }

  isHelperActive(wh: WatchHelper, path: string = wh.watchPath): boolean {
    return this.fsw.isPathGenerationActive(path, wh.pathGeneration);
  }

  private isOwnedActive(wh: WatchHelper, ownerPath?: string, path: string = wh.watchPath): boolean {
    return this.isHelperActive(wh, path) && (!ownerPath || this.isHelperActive(wh, ownerPath));
  }

  private candidateDepth(root: string, candidate: string): number {
    const relative = sp.relative(root, candidate);
    return relative ? relative.split(sp.sep).length : 0;
  }

  private async populateAncestry(wh: WatchHelper, root: string, directory: string): Promise<void> {
    if (!this.fsw.options.followSymlinks) return;
    const relative = sp.relative(root, directory);
    if (!relative) return;
    let ancestor = root;
    for (const part of relative.split(sp.sep)) {
      ancestor = sp.join(ancestor, part);
      try {
        wh.realpathAncestry.add(logicalPathKey(await fsrealpath(ancestor)));
      } catch {
        wh.realpathAncestry.add(logicalPathKey(ancestor));
      }
    }
  }

  private async checkDirStatus(dirPath: string): Promise<'dir' | 'missing' | 'non-dir' | 'error'> {
    try {
      const s = await statFollowed(dirPath, this.fsw.options.followSymlinks);
      return s.isDirectory() ? 'dir' : 'non-dir';
    } catch (error) {
      if (isMissingError(error)) return 'missing';
      this.reportError(error);
      return 'error';
    }
  }

  private async hasIgnoredUntrackedAncestor(root: string, candidate: string): Promise<boolean> {
    const relative = sp.relative(root, candidate);
    if (!relative) return false;
    const parts = relative.split(sp.sep);
    let ancestor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      ancestor = sp.join(ancestor, parts[i]);
      if (this.fsw.tree.peekDirectory(ancestor)) continue;
      let ancestorStats: Stats;
      try {
        ancestorStats = await lstat(ancestor);
      } catch (error) {
        if (isMissingError(error)) return false;
        this.reportError(error);
        return true;
      }
      if (this.fsw.isIgnored(ancestor, ancestorStats)) {
        this.removeIgnoredCandidate(root, ancestor);
        return true;
      }
      if (ancestorStats.isSymbolicLink() && this.fsw.options.followSymlinks) {
        try {
          if (this.fsw.isIgnored(ancestor, await stat(ancestor))) {
            this.removeIgnoredCandidate(root, ancestor);
            return true;
          }
        } catch (error) {
          if (isMissingError(error)) return false;
          this.reportError(error);
          return true;
        }
      }
    }
    return false;
  }

  private candidateIgnored(root: string, candidate: string, stats?: Stats): boolean {
    if (this.fsw.isIgnored(root)) return true;
    const relative = sp.relative(root, candidate);
    if (relative) {
      const parts = relative.split(sp.sep);
      let ancestor = root;
      for (let i = 0; i < parts.length - 1; i++) {
        ancestor = sp.join(ancestor, parts[i]);
        if (this.fsw.isIgnored(ancestor)) return true;
      }
    }
    return this.fsw.isIgnored(candidate, stats);
  }

  private removeIgnoredCandidate(root: string, candidate: string): void {
    if (candidate === root) return;
    const parentPath = sp.dirname(candidate);
    const item = sp.basename(candidate);
    if (this.fsw.tree.peekDirectory(parentPath)?.has(item)) this.fsw.removePath(parentPath, item);
  }

  private async highestMissingPath(root: string, candidate: string): Promise<string> {
    let missing = candidate;
    let ancestor = sp.dirname(candidate);
    while (true) {
      try {
        await lstat(ancestor);
        return missing;
      } catch (error) {
        if (!isMissingError(error)) {
          this.reportError(error);
          return missing;
        }
      }
      missing = ancestor;
      const parent = sp.dirname(ancestor);
      if (ancestor === root || parent === ancestor) return missing;
      ancestor = parent;
    }
  }

  private async addFollowedSymlink(
    root: string,
    parentPath: string,
    candidate: string,
    rootHelper: WatchHelper,
    helper: () => WatchHelper,
    depth: number
  ): Promise<void> {
    const linkHelper = helper().fork(candidate);
    linkHelper.recursiveRoot = undefined;
    await this.populateAncestry(linkHelper, root, parentPath);
    if (this.isHelperActive(rootHelper, candidate)) {
      await this.addPathOnce(candidate, false, linkHelper, depth);
    }
  }

  async reconcileNativeTrigger(
    root: string,
    rootHelper: WatchHelper,
    trigger: NativeTrigger,
    candidateOverride?: string,
    baseDepth = 0,
    exact?: ExactCandidate
  ): Promise<void> {
    const fsw = this.fsw;
    if (!this.isHelperActive(rootHelper, root)) return;
    let localHelper: WatchHelper | undefined;
    const helper = (): WatchHelper => (localHelper ??= rootHelper.withObservation(trigger));
    const candidate =
      candidateOverride ??
      (trigger.relativePath === null
        ? root
        : resolveRecursiveCandidate(root, trigger.relativePath));
    if (!candidate) {
      this.reportError(
        new Error(`Native watcher reported a path outside its root: ${trigger.relativePath}`)
      );
      return;
    }

    const depth = baseDepth + this.candidateDepth(root, candidate);
    const maxDepth = fsw.options.depth;
    if (maxDepth !== undefined && depth > maxDepth + 1) return;
    if (!fsw.options.followSymlinks && !exact && candidate !== root) {
      let ancestor = root;
      try {
        for (const part of sp.relative(root, candidate).split(sp.sep)) {
          if ((await lstat(ancestor)).isSymbolicLink()) return;
          ancestor = sp.join(ancestor, part);
        }
      } catch (error) {
        if (!isMissingError(error)) {
          this.reportError(error);
          return;
        }
      }
      if (!this.isHelperActive(rootHelper, candidate)) return;
    }
    if (this.candidateIgnored(root, candidate)) {
      this.removeIgnoredCandidate(root, candidate);
      return;
    }
    if (!exact && candidate !== root && fsw.hasStatIgnored()) {
      if (await this.hasIgnoredUntrackedAncestor(root, candidate)) return;
      if (!this.isHelperActive(rootHelper, candidate)) return;
    }

    const rescanAncestor = (dirPath: string) =>
      this.readDirectory(
        dirPath,
        false,
        helper().fork(dirPath),
        undefined,
        dirPath,
        Math.max(0, baseDepth + this.candidateDepth(root, dirPath))
      );

    let stats: Stats;
    try {
      stats = await lstat(candidate);
    } catch (error) {
      if (!isMissingError(error)) {
        this.reportError(error);
        if (!exact) await rescanAncestor(candidate === root ? root : sp.dirname(candidate));
        return;
      }
      if (fsw.closed) return;
      const missingPath =
        candidate === root ? root : await this.highestMissingPath(root, candidate);
      if (fsw.closed) return;
      if (missingPath === root) {
        fsw.removePath(sp.dirname(root), sp.basename(root), true);
        exact?.onRootMissing?.();
        return;
      }
      const parentPath = sp.dirname(missingPath);
      const item = sp.basename(missingPath);
      if (fsw.tree.getDirectory(parentPath).has(item)) fsw.removePath(parentPath, item);
      else if (!exact) await rescanAncestor(parentPath);
      return;
    }

    if (!this.isHelperActive(rootHelper, candidate)) return;
    if (this.candidateIgnored(root, candidate, stats)) {
      this.removeIgnoredCandidate(root, candidate);
      return;
    }

    if (!stats.isDirectory() && !(stats.isSymbolicLink() && fsw.options.followSymlinks)) {
      const initialCreate = fsw.tree.consumeInitialCreate(
        candidate,
        stats,
        trigger,
        fsw.options.ignoreInitial
      );
      if (initialCreate !== undefined) {
        if (initialCreate) fsw.emitEvent(initialCreate, candidate, stats);
        return;
      }
    }

    if (candidate === root) {
      if (!stats.isDirectory()) return;
      if (rootHelper.recursiveRoot === root)
        await this.rescanRecursiveTree(root, helper(), baseDepth);
      else await this.readDirectory(root, false, helper(), undefined, root, baseDepth);
      return;
    }

    const parentPath = sp.dirname(candidate);
    const item = sp.basename(candidate);
    let parent = fsw.tree.peekDirectory(parentPath);
    if (!parent) {
      for (let ancestor = parentPath; ancestor !== root; ) {
        const ancestorParent = sp.dirname(ancestor);
        if (ancestorParent === ancestor) break;
        const entry = fsw.tree.peekDirectory(ancestorParent);
        if (entry?.has(sp.basename(ancestor))) {
          if (!fsw.tree.symlinkPaths.has(logicalPathKey(ancestor))) {
            await this.reconcileNativeTrigger(root, rootHelper, trigger, ancestor, baseDepth);
            return;
          }
          break;
        }
        if (entry) break;
        ancestor = ancestorParent;
      }
      parent = fsw.tree.getDirectory(parentPath);
    }
    const tracked = parent.has(item);

    if (stats.isSymbolicLink() && !fsw.options.followSymlinks) {
      let target: string | Stats;
      try {
        target = await readLinkOrReplacement(candidate);
      } catch (error) {
        if (!this.isHelperActive(rootHelper, candidate)) return;
        if (!isMissingError(error)) this.reportError(error);
        else if (tracked) fsw.removePath(parentPath, item);
        return;
      }
      if (!this.isHelperActive(rootHelper, candidate)) return;
      if (typeof target === 'string') {
        if (!tracked) parent.add(item);
        fsw.tree.symlinkPaths.set(logicalPathKey(candidate), target);
        if (!tracked || !fsw.tree.isDuplicateObservation(candidate, stats, trigger)) {
          fsw.emitEvent(tracked ? EV.CHANGE : EV.ADD, candidate, stats);
        }
        if (!tracked) fsw.tree.recordObserved(candidate, stats, 'add', trigger);
        return;
      }
      stats = target;
      fsw.tree.symlinkPaths.delete(logicalPathKey(candidate));
      if (this.candidateIgnored(root, candidate, stats)) {
        this.removeIgnoredCandidate(root, candidate);
        return;
      }
    }

    if (stats.isSymbolicLink()) {
      const logicalKey = logicalPathKey(candidate);
      const previousTarget = fsw.tree.symlinkPaths.get(logicalKey);
      let currentTarget: string | undefined;
      try {
        currentTarget = await fsrealpath(candidate);
      } catch (error) {
        if (!isMissingError(error)) {
          this.reportError(error);
          return;
        }
      }
      const targetChanged =
        tracked &&
        (typeof previousTarget !== 'string' ||
          currentTarget === undefined ||
          logicalPathKey(previousTarget) !== logicalPathKey(currentTarget));
      if (targetChanged) {
        const isRoot = fsw.isRoot(candidate);
        fsw.removePath(parentPath, item, fsw.tree.observed.get(logicalKey)?.kind === 'directory');
        if (!isRoot && currentTarget && this.isHelperActive(rootHelper, candidate)) {
          await this.addFollowedSymlink(root, parentPath, candidate, rootHelper, helper, depth);
        }
        return;
      }
      const initialCreate = fsw.tree.consumeInitialCreate(
        candidate,
        stats,
        trigger,
        fsw.options.ignoreInitial
      );
      if (initialCreate !== undefined) {
        if (initialCreate) {
          fsw.closePath(candidate, true);
          await this.addFollowedSymlink(root, parentPath, candidate, rootHelper, helper, depth);
        }
        return;
      }
      if (!tracked) {
        await this.addFollowedSymlink(root, parentPath, candidate, rootHelper, helper, depth);
      } else if (!fsw.tree.watched.has(logicalKey)) {
        fsw.emitEvent(EV.CHANGE, candidate, stats);
      }
      return;
    }

    const replaceTracked = async (wasDirectory: boolean, addHelper: WatchHelper) => {
      const isRoot = fsw.isRoot(candidate);
      fsw.removePath(parentPath, item, wasDirectory);
      if (!isRoot && this.isHelperActive(rootHelper, candidate)) {
        await this.addPathOnce(candidate, false, addHelper, depth);
      }
    };

    if (stats.isDirectory()) {
      const dirHelper = helper().fork(candidate);
      const initialCreate = fsw.tree.consumeInitialCreate(
        candidate,
        stats,
        trigger,
        fsw.options.ignoreInitial
      );
      if (initialCreate !== undefined) {
        if (initialCreate) {
          fsw.closePath(candidate, true);
          await this.addPathOnce(candidate, false, dirHelper, depth);
        }
        return;
      }
      const wasFile = tracked && !fsw.tree.watched.has(logicalPathKey(candidate));
      if (!tracked) await this.addPathOnce(candidate, false, dirHelper, depth);
      else if (wasFile || fsw.tree.replacedSinceObserved(candidate, stats)) {
        await replaceTracked(!wasFile, dirHelper);
      } else if (maxDepth === undefined || depth <= maxDepth) {
        await this.readDirectory(candidate, false, dirHelper, undefined, candidate, depth);
      }
      return;
    }

    if (!tracked) {
      await this.addPathOnce(candidate, false, helper(), depth);
    } else if (fsw.tree.watched.has(logicalPathKey(candidate))) {
      await replaceTracked(true, helper());
    } else if (!fsw.tree.isDuplicateObservation(candidate, stats, trigger)) {
      fsw.emitEvent(EV.CHANGE, candidate, stats);
    }
  }

  watchRootParent(dir: string, wh: WatchHelper): PathCloser | undefined {
    if (!this.fsw.options.backendCapabilities.perDirectory || !isWindows) return;
    const parentPath = sp.dirname(dir);
    if (sp.resolve(parentPath) === sp.resolve(dir)) return;
    const canonicalParent = sp.normalize(sp.toNamespacedPath(sp.resolve(parentPath))).toLowerCase();
    const rootName = sp.basename(dir).toLowerCase();
    const generation = this.fsw.lifecycle.generation;
    let active = true;
    const matchesRoot = (relativePath: string | null): boolean => {
      if (relativePath === null) return true;
      const candidate = sp.isAbsolute(relativePath)
        ? sp.resolve(relativePath)
        : sp.resolve(parentPath, relativePath);
      return (
        sp.normalize(sp.toNamespacedPath(sp.dirname(candidate))).toLowerCase() ===
          canonicalParent && sp.basename(candidate).toLowerCase() === rootName
      );
    };
    const isActive = () =>
      active && this.fsw.lifecycle.isActive(generation) && this.isHelperActive(wh, dir);
    const subscription = setFsWatchListener(
      parentPath,
      sp.resolve(parentPath),
      { persistent: this.fsw.options.persistent },
      {
        publish: (trigger) => {
          if (trigger.kind !== 'native' || !matchesRoot(trigger.relativePath) || !isActive())
            return;
          void this.reconcileBackendTrigger(
            dir,
            false,
            trigger,
            async () => {
              let rootStats: Stats;
              try {
                rootStats = await lstat(dir);
              } catch (error) {
                if (isMissingError(error)) this.fsw.removePath(parentPath, sp.basename(dir), true);
                else this.reportError(error);
                return;
              }
              if (!isActive()) return;
              if (!rootStats.isDirectory()) {
                this.fsw.removePath(parentPath, sp.basename(dir), true);
                await this.addPathOnce(dir, false, wh, 0);
                return;
              }
              await this.readDirectory(dir, false, wh, undefined, dir, 0);
            },
            isActive
          );
        },
        errHandler: this.reportError,
        rawEmitter: (event, relativePath, details) => {
          if (matchesRoot(relativePath)) this.fsw.emitRaw(event, relativePath, details);
        },
      },
      this.fsw.lifecycle.abortController.signal
    );
    if (!subscription) return;
    return () => {
      if (!active) return;
      active = false;
      return subscription.close();
    };
  }

  async watchRecursiveDirectory(
    dir: string,
    initialAdd: boolean,
    depth: number,
    wh: WatchHelper
  ): Promise<PathCloser | false | undefined> {
    const fsw = this.fsw;
    const generation = fsw.lifecycle.generation;
    const rootKey = logicalPathKey(dir);
    const session = new DirectoryInitSession<NativeTrigger>();
    const fallbackClosers: PathCloser[] = [];
    let recovery: Promise<void> | undefined;
    let subscription: BackendSubscription | undefined;
    const scopeActive = (path: string = dir) =>
      fsw.lifecycle.isActive(generation) && fsw.isPathGenerationActive(path, wh.pathGeneration);
    const acceptsTrigger = (path: string = dir) => session.acceptsTrigger && scopeActive(path);

    const establishFallback = async (error: unknown): Promise<void> => {
      if (!scopeActive()) return;
      wh.recursiveRoot = undefined;
      wh.recursiveDisabled = true;
      let currentStats: Stats;
      try {
        currentStats = await lstat(dir);
      } catch (statError) {
        if (isMissingError(statError)) fsw.removePath(sp.dirname(dir), sp.basename(dir), true);
        else this.reportError(statError);
        this.reportError(error);
        return;
      }
      const closer = await this.handleDirectory(dir, currentStats, false, depth, undefined, wh);
      if (!scopeActive()) {
        if (typeof closer === 'function') await closer();
        return;
      }
      if (typeof closer === 'function') fallbackClosers.push(closer);
      await this.subscribeTrackedDirectories(dir, wh, depth);
      this.reportError(error);
    };

    const result = subscribeRecursiveNative(
      dir,
      fsw.options.persistent,
      {
        publish: (trigger) => {
          if (!acceptsTrigger()) return;
          if (session.isInitializing) {
            if (trigger.relativePath !== null) {
              const candidate = resolveRecursiveCandidate(dir, trigger.relativePath);
              if (
                candidate &&
                (fsw.isUnwatched(candidate) || this.candidateIgnored(dir, candidate))
              ) {
                return;
              }
            }
            session.buffer.push(trigger);
            return;
          }
          const coalescePath =
            trigger.relativePath === null
              ? dir
              : (resolveRecursiveCandidate(dir, trigger.relativePath) ?? dir);
          void this.reconcileBackendTrigger(
            dir,
            true,
            trigger,
            () => (acceptsTrigger() ? this.reconcileNativeTrigger(dir, wh, trigger) : undefined),
            () => acceptsTrigger(coalescePath)
          );
        },
        failure: (error) => {
          if (!acceptsTrigger()) return;
          const mode = session.beginRecovery(error);
          if (!mode) return;
          fsw.tree.recursiveRoots.delete(rootKey);
          if (mode === 'immediate') {
            recovery = fsw.reconciliation.enqueue(dir, () => establishFallback(error), false);
          }
        },
        rawEmitter: (...args) => fsw.emitRaw(...args),
      },
      fsw.lifecycle.abortController.signal
    );
    if (result.kind === 'unsupported') return false;
    if (result.kind === 'failed') throw result.error;
    subscription = result.subscription;
    fsw.tree.recursiveRoots.add(rootKey);
    wh.recursiveRoot = dir;

    const close = async (): Promise<void> => {
      if (!session.close()) return;
      fsw.tree.recursiveRoots.delete(rootKey);
      await subscription?.close();
      if (recovery) await Promise.allSettled([recovery]);
      await Promise.allSettled(fallbackClosers.map((c) => c()));
    };

    try {
      await this.scanRecursiveTree(dir, initialAdd, wh, depth);
      if (!session.deferredFailure) {
        const enqueueOverflow = (coalesce: boolean) => {
          const trigger = recoveryTrigger(subscription!.resource);
          return this.reconcileBackendTrigger(
            dir,
            true,
            trigger,
            () => (acceptsTrigger() ? this.reconcileNativeTrigger(dir, wh, trigger) : undefined),
            () => acceptsTrigger(),
            coalesce
          );
        };
        const outcome = await session.replayAndGoLive(
          () => acceptsTrigger(),
          () => enqueueOverflow(false),
          async (trigger) => {
            if (trigger.rawEvent === 'rename' && trigger.relativePath !== null) {
              const candidate = resolveRecursiveCandidate(dir, trigger.relativePath);
              if (
                candidate &&
                candidate !== dir &&
                fsw.tree.getDirectory(sp.dirname(candidate)).has(sp.basename(candidate))
              ) {
                fsw.tree.markInitialCreate(candidate);
              }
            }
            await this.reconcileBackendTrigger(
              dir,
              true,
              trigger,
              () => this.reconcileNativeTrigger(dir, wh, trigger),
              () => acceptsTrigger(),
              false
            );
          }
        );
        if (outcome.kind === 'deferred-overflow') void enqueueOverflow(true);
      }
      if (session.deferredFailure) await establishFallback(session.deferredFailure.error);
      fsw.tree.clearInitialCreates(dir);
    } catch (error) {
      await close();
      throw error;
    }
    if (!scopeActive()) {
      await close();
      return;
    }
    return close;
  }

  private async subscribeTrackedDirectories(
    root: string,
    wh: WatchHelper,
    baseDepth: number
  ): Promise<void> {
    const fsw = this.fsw;
    const absoluteRoot = sp.resolve(root);
    const needsSub = (path: string): boolean => {
      const key = logicalPathKey(path);
      return (
        this.isHelperActive(wh, path) &&
        !fsw.lifecycle.closers.has(key) &&
        !fsw.tree.symlinkPaths.has(key) &&
        (fsw.tree.peekDirectory(sp.dirname(path))?.has(sp.basename(path)) ?? false)
      );
    };
    const dirs = [...fsw.tree.watched.values()]
      .filter((e) => isStrictlyInside(absoluteRoot, e.path))
      .map((e) => sp.join(root, sp.relative(absoluteRoot, e.path)))
      .filter(needsSub)
      .sort((a, b) => a.length - b.length);
    let next = 0;
    const worker = async () => {
      while (next < dirs.length) {
        const d = dirs[next++];
        if (needsSub(d))
          await this.addPathOnce(d, false, wh, baseDepth + this.candidateDepth(root, d));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(FALLBACK_SUBSCRIBE_CONCURRENCY, dirs.length) }, worker)
    );
  }

  private async watchTargetedChild(
    dir: string,
    stats: Stats,
    depth: number,
    target: string,
    wh: WatchHelper,
    ownerPath?: string
  ): Promise<DirectoryWatchOutcome> {
    const targetPath = sp.join(dir, target);
    const owner = wh.linkParent ? targetPath : (ownerPath ?? targetPath);
    const isIntermediate = !wh.linkParent && logicalPathKey(owner) !== logicalPathKey(targetPath);
    let active = true;
    let steppedDown = false;
    const isWaitActive = (checkPath: string = targetPath): boolean =>
      active && this.isOwnedActive(wh, wh.linkParent ? undefined : owner, checkPath);
    const rewatchOwner = () => {
      if (isWaitActive(targetPath)) this.fsw.rewatchMissingPath(owner);
    };
    const removeObserved = (dirPath: string) => {
      if (!isIntermediate && this.fsw.tree.getDirectory(dirPath).has(target)) {
        this.fsw.removePath(dirPath, target);
      }
      rewatchOwner();
    };
    const checkIntermediate = async (initialCheck: boolean) => {
      let targetStats: Stats;
      try {
        targetStats = await statFollowed(targetPath, this.fsw.options.followSymlinks);
      } catch (error) {
        if (!isMissingError(error)) this.reportError(error);
        return;
      }
      if (
        !isWaitActive(targetPath) ||
        !targetStats.isDirectory() ||
        this.fsw.isIgnored(targetPath, targetStats)
      ) {
        return;
      }
      if (initialCheck) steppedDown = true;
      else rewatchOwner();
    };
    const observeDirectory = async (
      dirPath: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ) => {
      if (!isWaitActive(dirPath)) return;
      if (trigger.kind === 'poll' && !currentStats?.isDirectory()) {
        removeObserved(dirPath);
        return;
      }
      if (trigger.kind === 'native' && (await this.checkDirStatus(dirPath)) !== 'dir') {
        if (isWaitActive(dirPath)) removeObserved(dirPath);
        return;
      }
      if (isIntermediate) await checkIntermediate(false);
      else await this.readDirectory(dirPath, false, wh, target, dir, depth);
    };
    const reconcile = (
      candidate: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ): Promise<void> | undefined => {
      if (!isWaitActive(candidate)) return;
      if (trigger.kind === 'native') {
        if (candidate === dir || sameName(sp.basename(candidate), target)) {
          if (isIntermediate) {
            return (async () => {
              if (
                (candidate === dir || trigger.relativePath === null) &&
                (await this.checkDirStatus(dir)) !== 'dir'
              ) {
                if (isWaitActive(dir)) removeObserved(dir);
                return;
              }
              await checkIntermediate(false);
            })();
          }
          return this.reconcileNativeTrigger(dir, wh, trigger, targetPath, depth, {
            onRootMissing: rewatchOwner,
          });
        }
        if (wh.linkParent) {
          if (
            trigger.relativePath !== null &&
            sp.basename(candidate) !== sp.basename(sp.resolve(dir))
          ) {
            return;
          }
          return (async () => {
            try {
              if ((await lstat(dir)).isDirectory()) return;
            } catch (error) {
              if (!isMissingError(error)) {
                this.reportError(error);
                return;
              }
            }
            removeObserved(dir);
          })();
        }
      }
      return observeDirectory(dir, currentStats, trigger);
    };

    const backendCloser = this.subscribePath(
      dir,
      reconcile,
      stats.isDirectory() ? stats : undefined,
      true,
      owner
    );
    if (!backendCloser) return;

    if (wh.linkParent) {
      try {
        await lstat(targetPath);
      } catch (error) {
        if (isMissingError(error) && isWaitActive(targetPath)) removeObserved(dir);
        else if (!isMissingError(error)) this.reportError(error);
      }
    } else if (isIntermediate) {
      await checkIntermediate(true);
      if (steppedDown) {
        active = false;
        await backendCloser();
        return 'retry-root';
      }
    } else {
      const check = recoveryTrigger(sp.resolve(dir));
      await this.fsw.reconciliation.enqueue(
        owner,
        async () => {
          if (isWaitActive(targetPath) && !this.fsw.tree.getDirectory(dir).has(target)) {
            await reconcile(targetPath, undefined, check);
          }
        },
        owner
      );
    }

    if (!isWaitActive(dir)) {
      active = false;
      await backendCloser();
      return;
    }
    return () => {
      if (!active) return;
      active = false;
      return backendCloser();
    };
  }

  async handleDirectory(
    dir: string,
    stats: Stats,
    initialAdd: boolean,
    depth: number,
    target: string | undefined,
    wh: WatchHelper,
    ownerPath?: string
  ): Promise<DirectoryWatchOutcome> {
    if (!this.isOwnedActive(wh, ownerPath, dir)) return;
    if (target) {
      this.fsw.tree.getDirectory(dir);
      const oDepth = this.fsw.options.depth;
      if (oDepth != null && depth > oDepth) return;
      if (wh.recursiveRoot) return;
      return this.watchTargetedChild(dir, stats, depth, target, wh, ownerPath);
    }

    const parentDir = this.fsw.tree.getDirectory(sp.dirname(dir));
    const tracked = parentDir.has(sp.basename(dir));
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !tracked) {
      this.fsw.emitEvent(EV.ADD_DIR, dir, stats);
    }
    parentDir.add(sp.basename(dir));
    this.fsw.tree.getDirectory(dir);
    this.fsw.tree.recordObserved(
      dir,
      stats,
      tracked ? undefined : 'add',
      wh.observationTrigger,
      initialAdd && Boolean(wh.recursiveRoot),
      true
    );

    const oDepth = this.fsw.options.depth;
    if (oDepth != null && depth > oDepth) return;
    if (
      this.fsw.options.backendCapabilities.recursive &&
      depth === 0 &&
      !wh.recursiveRoot &&
      !wh.recursiveDisabled
    ) {
      const recursiveCloser = await this.watchRecursiveDirectory(dir, initialAdd, depth, wh);
      if (recursiveCloser !== false) return recursiveCloser;
    }
    if (wh.recursiveRoot) {
      await this.scanRecursiveTree(dir, initialAdd, wh, depth);
      return;
    }

    type BufferedDirTrigger = { path: string; stats?: Stats; trigger: BackendTrigger };
    const session = new DirectoryInitSession<BufferedDirTrigger>();
    const replayCreates = new Set<string>();
    let listed: ListedFileSnapshots | undefined = !this.fsw.options.backendCapabilities.polling
      ? new ListedFileSnapshots()
      : undefined;
    let rescanOnFirstCallback = isMacos;
    const isActive = (path: string = dir) =>
      session.acceptsTrigger && this.isHelperActive(wh, path);
    const observeDirectory = async (
      dirPath: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ) => {
      if (!isActive(dirPath)) return;
      if (
        (trigger.kind === 'poll' && !currentStats?.isDirectory()) ||
        this.fsw.isIgnored(dirPath)
      ) {
        this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
        return;
      }
      if (trigger.kind === 'native') {
        const status = await this.checkDirStatus(dirPath);
        if (status === 'error') return;
        if (status !== 'dir') {
          this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
          if (status === 'non-dir') await this.addPathOnce(dirPath, false, wh, depth);
          return;
        }
      }
      await this.readDirectory(
        dirPath,
        false,
        wh,
        undefined,
        dir,
        depth,
        session.isInitializing ? listed : undefined
      );
    };

    const rootParentCloser = depth === 0 ? this.watchRootParent(dir, wh) : undefined;
    let closer = this.subscribePath(
      dir,
      (candidate, currentStats, trigger) => {
        if (!isActive(candidate)) return;
        if (session.isInitializing) {
          if (
            candidate !== dir &&
            (this.fsw.isUnwatched(candidate) || this.candidateIgnored(dir, candidate))
          ) {
            return;
          }
          session.buffer.push({ path: candidate, stats: currentStats, trigger });
          return;
        }
        if (trigger.kind === 'native') {
          if (rescanOnFirstCallback) {
            rescanOnFirstCallback = false;
            return (async () => {
              await this.reconcileNativeTrigger(dir, wh, trigger, candidate, depth);
              await observeDirectory(dir, undefined, trigger);
            })();
          }
          return this.reconcileNativeTrigger(dir, wh, trigger, candidate, depth);
        }
        return observeDirectory(dir, currentStats, trigger);
      },
      stats.isDirectory() ? stats : undefined,
      true,
      dir
    );

    try {
      await this.readDirectory(dir, initialAdd, wh, undefined, dir, depth, listed);
      const replayOutcome = await session.replayAndGoLive(
        () => !this.fsw.closed && isActive(dir),
        (overflow) => observeDirectory(dir, overflow.stats, overflow.trigger),
        async (event) => {
          if (
            event.trigger.kind === 'native' &&
            event.trigger.rawEvent === 'rename' &&
            event.path !== dir &&
            this.fsw.tree.getDirectory(sp.dirname(event.path)).has(sp.basename(event.path))
          ) {
            this.fsw.tree.markInitialCreate(event.path);
            replayCreates.add(event.path);
          }
          await this.reconcileBackendTrigger(
            dir,
            true,
            event.trigger,
            () =>
              event.trigger.kind === 'native'
                ? this.reconcileNativeTrigger(dir, wh, event.trigger, event.path, depth)
                : observeDirectory(dir, event.stats, event.trigger),
            () => isActive(event.path),
            false
          );
        }
      );
      if (replayOutcome.kind === 'deferred-overflow') {
        const { overflow } = replayOutcome;
        void this.reconcileBackendTrigger(
          dir,
          false,
          overflow.trigger,
          () => observeDirectory(dir, overflow.stats, overflow.trigger),
          () => isActive(dir),
          true
        );
      }
    } finally {
      listed?.clear();
      listed = undefined;
      replayCreates.forEach((path) => this.fsw.tree.clearInitialCreate(path));
    }

    const combined = composeClosers(closer, rootParentCloser);
    if (!this.isHelperActive(wh, dir)) {
      session.close();
      if (combined) await combined();
      return;
    }
    if (!combined) return;
    return () => {
      if (!session.close()) return;
      return combined();
    };
  }

  private async watchLinkParent(
    wh: WatchHelper,
    initialAdd: boolean,
    depth: number
  ): Promise<PathCloser | undefined> {
    const parent = sp.dirname(wh.watchPath);
    const parentStats = await stat(parent);
    const parentHelper = this.fsw.createHelper(parent);
    parentHelper.pathGeneration = wh.pathGeneration;
    parentHelper.linkParent = true;
    const outcome = await this.handleDirectory(
      parent,
      parentStats,
      initialAdd,
      depth,
      sp.basename(wh.watchPath),
      parentHelper
    );
    return typeof outcome === 'function' ? outcome : undefined;
  }

  async addRoot(
    path: string,
    initialAdd: boolean,
    pathGeneration: number,
    target?: string
  ): Promise<void> {
    const requestedRoot = target ? sp.join(path, target) : path;
    let candidate = path;
    let childTarget = target;
    let retries = 0;
    const generation = this.fsw.lifecycle.generation;
    while (this.fsw.lifecycle.isActive(generation)) {
      const outcome = await this.addPathOnce(
        candidate,
        initialAdd,
        undefined,
        0,
        childTarget,
        pathGeneration,
        requestedRoot
      );
      if (outcome === 'complete') return;
      if (outcome === 'retry-root') {
        if (++retries > MAX_ROOT_RETRIES) return;
        candidate = path;
        childTarget = target;
        continue;
      }
      const parent = sp.dirname(candidate);
      if (parent === candidate) return;
      childTarget = sp.basename(candidate);
      candidate = parent;
    }
  }

  public async addPathOnce(
    path: string,
    initialAdd: boolean,
    priorWh: WatchHelper | undefined,
    depth: number,
    target?: string,
    pathGeneration?: number,
    ownerPath?: string
  ): Promise<AddPathOutcome> {
    if (this.fsw.isIgnored(path) || this.fsw.closed) return 'complete';
    const wh = priorWh ? priorWh.fork(path) : this.fsw.createHelper(path);
    if (!priorWh && pathGeneration !== undefined) wh.pathGeneration = pathGeneration;
    if (!this.isOwnedActive(wh, ownerPath)) return 'complete';

    try {
      let linkStats = await lstat(wh.watchPath);
      if (!this.isOwnedActive(wh, ownerPath) || this.fsw.isIgnored(wh.watchPath, linkStats)) {
        return 'complete';
      }
      const follow = this.fsw.options.followSymlinks;
      let linkTarget: string | undefined;
      if (!follow && linkStats.isSymbolicLink()) {
        const result = await readLinkOrReplacement(wh.watchPath);
        if (!this.isOwnedActive(wh, ownerPath)) return 'complete';
        if (typeof result === 'string') linkTarget = result;
        else {
          linkStats = result;
          if (this.fsw.isIgnored(wh.watchPath, linkStats)) return 'complete';
        }
      }
      const isSymbolicLink = linkStats.isSymbolicLink();
      const stats = isSymbolicLink && follow ? await stat(wh.watchPath) : linkStats;
      const followedTarget = isSymbolicLink && follow ? await fsrealpath(path) : undefined;
      if (
        followedTarget !== undefined &&
        (!this.isOwnedActive(wh, ownerPath) || this.fsw.isIgnored(wh.watchPath, stats))
      ) {
        return 'complete';
      }
      if (target !== undefined && !stats.isDirectory()) return 'watch-parent';

      let closer: PathCloser | undefined;
      if (stats.isDirectory()) {
        const absPath = logicalPathKey(path);
        const targetPath = followedTarget ?? path;
        const targetKey = logicalPathKey(
          followedTarget ?? (follow ? await fsrealpath(path) : path)
        );
        if (!this.isOwnedActive(wh, ownerPath)) return 'complete';
        const expandsChained =
          isSymbolicLink &&
          priorWh !== undefined &&
          wh.symlinkDepth > 0 &&
          target === undefined &&
          (this.fsw.options.depth == null || depth <= this.fsw.options.depth);
        if (
          isSymbolicLink &&
          (wh.realpathAncestry.has(targetKey) ||
            (expandsChained &&
              !this.fsw.tree.canFollowSymlinkTarget(targetKey, absPath, wh.symlinkDepth)))
        ) {
          this.fsw.tree.getDirectory(sp.dirname(wh.watchPath)).add(sp.basename(wh.watchPath));
          this.fsw.tree.getDirectory(wh.watchPath);
          this.fsw.tree.symlinkPaths.set(absPath, targetPath);
          this.fsw.tree.recordObserved(
            wh.watchPath,
            stats,
            'add',
            wh.observationTrigger,
            initialAdd && Boolean(wh.recursiveRoot)
          );
          if (!(initialAdd && this.fsw.options.ignoreInitial)) {
            this.fsw.emitEvent(EV.ADD_DIR, wh.watchPath, stats);
          }
          return 'complete';
        }
        wh.realpathAncestry.add(targetKey);
        if (isSymbolicLink) {
          if (wh.recursiveRoot) wh.recursiveRoot = undefined;
          wh.recursiveDisabled = true;
          if (priorWh !== undefined) wh.symlinkDepth += 1;
        }
        if (expandsChained) this.fsw.tree.registerFollowedSymlinkTarget(targetKey, absPath);
        let dirOutcome: DirectoryWatchOutcome;
        try {
          dirOutcome = await this.handleDirectory(
            wh.watchPath,
            stats,
            initialAdd,
            depth,
            target,
            wh,
            ownerPath
          );
        } catch (error) {
          if (expandsChained) this.fsw.tree.unregisterFollowedSymlink(absPath);
          throw error;
        }
        if (dirOutcome === 'retry-root') {
          if (expandsChained) this.fsw.tree.unregisterFollowedSymlink(absPath);
          return 'retry-root';
        }
        closer = dirOutcome;
        if (!this.isOwnedActive(wh, ownerPath)) {
          if (expandsChained) this.fsw.tree.unregisterFollowedSymlink(absPath);
          if (closer) await closer();
          return 'complete';
        }
        if (target && !closer) {
          if (expandsChained) this.fsw.tree.unregisterFollowedSymlink(absPath);
          try {
            if ((await statFollowed(wh.watchPath, follow)).isDirectory()) return 'complete';
          } catch (error) {
            if (!isMissingError(error)) return 'complete';
          }
          return 'watch-parent';
        }
        if (isSymbolicLink) this.fsw.tree.symlinkPaths.set(absPath, targetPath);
        const { polling, perDirectory } = this.fsw.options.backendCapabilities;
        if (
          isSymbolicLink &&
          !priorWh &&
          !target &&
          !polling &&
          !(isWindows && perDirectory) &&
          (await isReadable(sp.dirname(wh.watchPath)))
        ) {
          closer = composeClosers(closer, await this.watchLinkParent(wh, initialAdd, depth));
        }
      } else {
        if (followedTarget) this.fsw.tree.symlinkPaths.set(logicalPathKey(path), followedTarget);
        const retainsFact =
          !this.fsw.options.backendCapabilities.polling && !wh.recursiveRoot && !priorWh;
        const fileCloser = this.handleFile(
          wh.watchPath,
          stats,
          initialAdd,
          !wh.recursiveRoot,
          wh.observationTrigger,
          initialAdd && Boolean(wh.recursiveRoot),
          retainsFact,
          wh,
          depth
        );
        if (linkTarget !== undefined) {
          this.fsw.tree.symlinkPaths.set(logicalPathKey(path), linkTarget);
          if (wh.recursiveRoot) return 'complete';
          closer = composeClosers(
            fileCloser,
            await this.watchLinkParent(wh, initialAdd, depth),
            this.watchSymlinkDeletion(wh.watchPath)
          );
          if (!this.isHelperActive(wh)) {
            if (closer) await closer();
            return 'complete';
          }
        } else {
          const targetPath = followedTarget ?? (retainsFact ? wh.watchPath : undefined);
          closer = composeClosers(
            fileCloser,
            targetPath
              ? this.subscribeMappedFile(
                  wh.watchPath,
                  targetPath,
                  wh,
                  depth,
                  isMacos && stats.isFile()
                )
              : undefined,
            retainsFact && followedTarget
              ? await this.watchLinkParent(wh, initialAdd, depth)
              : undefined
          );
        }
      }

      if (!this.isOwnedActive(wh, ownerPath)) {
        if (closer) await closer();
        return 'complete';
      }
      if (closer)
        this.fsw.addPathCloser(ownerPath ?? (target ? sp.join(path, target) : path), closer);
      return 'complete';
    } catch (error) {
      if (!this.isOwnedActive(wh, ownerPath)) return 'complete';
      this.fsw.handleError(error);
      return 'watch-parent';
    }
  }
}
