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
  type FSWInstanceOptions,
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
import { type DirEntry, resolveRecursiveCandidate, type WatcherContext } from './tree.js';

const EV = EVENTS;
const RECURSIVE_TRIGGER_BUFFER_LIMIT = 1024;
const MAX_INITIAL_OVERFLOW_RESCANS = 4;
const MAX_ROOT_RETRIES = 16;
const MAX_NATIVE_RESUBSCRIBES = 3;
const FALLBACK_SUBSCRIBE_CONCURRENCY = 16;
type AddPathOutcome = 'complete' | 'watch-parent' | 'retry-root';
type MappedFileSnapshot = Stats | false;
type DirectoryWatchOutcome = (() => void | Promise<void>) | 'retry-root' | undefined;
/** Reconcile exactly one candidate path; its siblings are never scanned. */
type ExactCandidate = { onRootMissing?: () => void };
const EXACT_CANDIDATE: ExactCandidate = Object.freeze({});

type NativeRetryState =
  | { phase: 'active'; subscription: BackendSubscription; resubscribes: number }
  | { phase: 'detached' }
  | { phase: 'closed' };

/**
 * Owns retry-on-failure and teardown for a native backend subscription.
 * Transitions explicitly between `active`, `detached` (retries exhausted),
 * and `closed`.
 */
class NativeRetryController {
  private state: NativeRetryState = { phase: 'detached' };

  get active(): boolean {
    return this.state.phase !== 'closed';
  }

  get hasSubscription(): boolean {
    return this.state.phase === 'active';
  }

  start(open: () => BackendSubscription | undefined): boolean {
    const subscription = open();
    if (!subscription) return false;
    this.state = { phase: 'active', subscription, resubscribes: 0 };
    return true;
  }

  onEvent(): void {
    if (this.state.phase === 'active') this.state.resubscribes = 0;
  }

  /**
   * Handles a retired backend handle. Returns true when the subscription was
   * live and the caller should publish a recovery invalidation.
   */
  onFailure(open: () => BackendSubscription | undefined, isActive: () => boolean): boolean {
    if (this.state.phase !== 'active') return false;
    if (!isActive()) {
      this.state = { phase: 'detached' };
      return false;
    }
    if (this.state.resubscribes < MAX_NATIVE_RESUBSCRIBES) {
      const nextCount = this.state.resubscribes + 1;
      const replacement = open();
      this.state = replacement
        ? { phase: 'active', subscription: replacement, resubscribes: nextCount }
        : { phase: 'detached' };
    } else {
      this.state = { phase: 'detached' };
    }
    return true;
  }

  close(): void | Promise<void> {
    if (this.state.phase === 'closed') return;
    const subscription = this.state.phase === 'active' ? this.state.subscription : undefined;
    this.state = { phase: 'closed' };
    return subscription?.close();
  }
}

type MappedFileMode =
  | { kind: 'dual-active'; exact: BackendSubscription }
  | { kind: 'exact-fired-awaiting-dir-echo'; snapshot?: MappedFileSnapshot }
  | { kind: 'directory-only' }
  | { kind: 'closed' };

type DirectoryInitPhase = 'scanning' | 'replaying' | 'live' | 'recovering' | 'closed';
type ReplayOutcome<T> =
  | { kind: 'live' }
  | { kind: 'deferred-overflow'; overflow: T }
  | { kind: 'inactive' };

/**
 * Shared subscribe -> scan -> replay (with overflow rescan) -> live/recovering
 * lifecycle used by both per-directory and recursive directory watchers.
 */
class DirectoryInitSession<T> {
  phase: DirectoryInitPhase = 'scanning';
  readonly buffer = new ReplayBuffer<T>(RECURSIVE_TRIGGER_BUFFER_LIMIT);
  private pendingFailure?: { error: unknown };

  get acceptsTrigger(): boolean {
    return this.phase !== 'recovering' && this.phase !== 'closed';
  }

  get isInitializing(): boolean {
    return this.phase === 'scanning' || this.phase === 'replaying';
  }

  get deferredFailure(): { error: unknown } | undefined {
    return this.pendingFailure;
  }

  /**
   * Transitions to `recovering`. Returns `'immediate'` when already live
   * (caller enqueues fallback now) or `'deferred'` when still initializing
   * (caller runs fallback once scan/replay unwinds).
   */
  beginRecovery(error: unknown): 'immediate' | 'deferred' | undefined {
    if (!this.acceptsTrigger) return;
    const wasLive = this.phase === 'live';
    this.phase = 'recovering';
    this.pendingFailure = { error };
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
        const entry = this.buffer.entries[index++];
        await onEntry(entry);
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

/** An invalidation with no name: reconcile the whole subscribed path. */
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

// A link can become a regular entry between lstat and readlink. Confirm that
// transition once, without retrying indefinitely or swallowing other errors.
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

/**
 * Compact per-directory file identity snapshot used only while initializing.
 * Initial scans append raw fields into a Float64Array (zero per-file objects or
 * Map hashing, independent of listener-visible Stats); only an overflow rescan
 * materializes a Map for lookup and pruning.
 */
export class ListedFileSnapshots {
  private mode: 'empty' | 'compact' | 'map' = 'empty';
  private names: string[] = [];
  private values?: Float64Array;
  private count = 0;
  private map?: Map<string, StatIdentity>;

  hasListing(): boolean {
    // Once materialized, the map stays authoritative even if pruning empties it.
    return this.mode !== 'empty';
  }

  append(item: string, stats: Stats): void {
    const { size, mtimeMs, ino, mode } = statIdentity(stats);
    if (this.mode === 'map') {
      this.map!.set(item, { size, mtimeMs, ino, mode });
      return;
    }
    const index = this.count;
    const offset = index * 4;
    let values = this.values;
    if (!values) {
      values = new Float64Array(64);
      this.values = values;
    } else if (offset >= values.length) {
      const next = new Float64Array(values.length * 2);
      next.set(values);
      values = next;
      this.values = values;
    }
    this.names.push(item);
    values[offset] = size;
    values[offset + 1] = mtimeMs;
    values[offset + 2] = ino;
    values[offset + 3] = mode;
    this.count = index + 1;
    this.mode = 'compact';
  }

  prepareRescan(): void {
    if (this.mode === 'map') return;
    const map = new Map<string, StatIdentity>();
    const values = this.values;
    if (values) {
      for (let index = 0; index < this.count; index++) {
        const offset = index * 4;
        map.set(this.names[index], {
          size: values[offset],
          mtimeMs: values[offset + 1],
          ino: values[offset + 2],
          mode: values[offset + 3],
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
    const map = this.map!;
    const before = map.get(item);
    map.set(item, { size, mtimeMs, ino, mode });
    return before;
  }

  delete(item: string): void {
    if (this.mode === 'map') this.map!.delete(item);
  }

  prune(current: Set<string>): void {
    if (this.mode !== 'map') return;
    const map = this.map!;
    for (const item of map.keys()) {
      if (!current.has(item)) map.delete(item);
    }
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

class ReplayBuffer<T> {
  readonly entries: T[] = [];
  overflow?: T;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  get overflowed(): boolean {
    return this.overflow !== undefined;
  }
  push(value: T): void {
    if (this.entries.length < this.limit && !this.overflowed) this.entries.push(value);
    else this.overflow = value;
  }
  clear(): void {
    this.entries.length = 0;
    this.overflow = undefined;
  }
}

type ScanOutcome = { complete: boolean; error?: unknown; failures: unknown[] };
/** Collects what a recursive rescan saw so absent tracked entries can be removed. */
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
    if (!result) return;
    tasks.push(Promise.resolve(result));
  });
  return new Promise<{ complete: boolean; error?: unknown }>((resolve) => {
    stream.once('end', () => resolve({ complete: true }));
    stream.once('close', () => resolve({ complete: false }));
    stream.once(EV.ERROR, (error) => resolve({ complete: false, error }));
  }).then(async ({ complete, error }) => {
    const settled = await Promise.allSettled(tasks);
    const failures = settled
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    return { complete: complete && failures.length === 0, error, failures };
  });
}

const binaryExtensions = new Set(
  `3dm 3ds 3g2 3gp 7z a aac adp afdesign afphoto afpub ai aif aiff alz ape apk appimage ar arj asf au avi bak baml bh bin bk bmp btif bz2 bzip2 cab caf cgm class cmx cpio cr2 cur dat dcm deb dex djvu dll dmg dng doc docm docx dot dotm dra ds_store dsk dts dtshd dvb dwg dxf ecelp4800 ecelp7470 ecelp9600 egg eol eot epub exe f4v fbs fh fla flac flatpak fli flv fpx fst fvt g3 gh gif graffle gz gzip h261 h263 h264 icns ico ief img ipa iso jar jpeg jpg jpgv jpm jxr key ktx lha lib lvp lz lzh lzma lzo m3u m4a m4v mar mdi mht mid midi mj2 mka mkv mmr mng mobi mov movie mp3 mp4 mp4a mpeg mpg mpga mxu nef npx numbers nupkg o odp ods odt oga ogg ogv otf ott pages pbm pcx pdb pdf pea pgm pic png pnm pot potm potx ppa ppam ppm pps ppsm ppsx ppt pptm pptx psd pya pyc pyo pyv qt rar ras raw resources rgb rip rlc rmf rmvb rpm rtf rz s3m s7z scpt sgi shar snap sil sketch slk smv snk so stl suo sub swf tar tbz tbz2 tga tgz thmx tif tiff tlz ttc ttf txz udf uvh uvi uvm uvp uvs uvu viv vob war wav wax wbmp wdp weba webm webp whl wim wm wma wmv wmx woff woff2 wrm wvx xbm xif xla xlam xls xlsb xlsm xlsx xlt xltm xltx xm xmind xpi xpm xwd xz z zip zipx`.split(
    ' '
  )
);
function isBinaryPath(filePath: string) {
  return binaryExtensions.has(sp.extname(filePath).slice(1).toLowerCase());
}

/** The only scanner, subscriber, and filesystem transition engine. */
export class ObservationEngine {
  fsw: WatcherContext;
  reportError: (error: unknown) => void;
  constructor(fsW: WatcherContext) {
    this.fsw = fsW;
    this.reportError = (error) => fsW.handleError(error);
  }

  /**
   * Watch a path with the owned polling scheduler or fs.watch.
   * @param path to file or dir
   * @param listener on fs change
   * @returns closer for the watcher instance
   */
  subscribePath(
    path: string,
    listener: (
      path: string,
      newStats: Stats | undefined,
      trigger: BackendTrigger
    ) => void | Promise<void>,
    initialStats?: Stats,
    mapRelative = false,
    queueScope: string = path
  ): (() => void | Promise<void>) | undefined {
    const opts = this.fsw.options;
    const basename = sp.basename(path);
    const absolutePath = sp.resolve(path);
    const options: Partial<FSWInstanceOptions> = {
      persistent: opts.persistent,
    };
    const generation = this.fsw.lifecycle.generation;
    if (opts.backendCapabilities.polling) {
      let active = true;
      const isActive = () => active && this.fsw.lifecycle.isActive(generation);
      const publish = (trigger: BackendTrigger): void => {
        void this.reconcileBackendTrigger(
          path,
          mapRelative,
          trigger,
          (candidate) => {
            if (!isActive()) return;
            return listener(
              candidate,
              trigger.kind === 'poll' && !isMissingObservation(trigger.current)
                ? trigger.current
                : undefined,
              trigger
            );
          },
          isActive,
          true,
          queueScope
        );
      };
      const enableBin = opts.pollingInterval !== opts.pollingBinaryInterval;
      const pollingInterval =
        enableBin && isBinaryPath(basename) ? opts.pollingBinaryInterval : opts.pollingInterval;
      const subscription = setPollingListener(
        path,
        absolutePath,
        {
          interval: pollingInterval,
          persistent: opts.persistent,
          followSymlinks: opts.followSymlinks,
        },
        this.fsw.scheduler,
        {
          publish,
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
    const publish = (trigger: BackendTrigger): void => {
      void this.reconcileBackendTrigger(
        path,
        mapRelative,
        trigger,
        (candidate) => {
          if (!isActive()) return;
          return listener(candidate, undefined, trigger);
        },
        isActive,
        true,
        queueScope
      );
    };
    const openNative = (): BackendSubscription | undefined =>
      setFsWatchListener(
        path,
        absolutePath,
        options,
        {
          publish: (trigger) => {
            controller.onEvent();
            publish(trigger);
          },
          errHandler: this.reportError,
          rawEmitter: (event, name, details) => {
            // A parent subscription for a single child must not expose sibling names.
            if (
              queueScope !== path &&
              name !== null &&
              sp.relative(queueScope, sp.resolve(path, name)) !== ''
            )
              return;
            this.fsw.emitRaw(event, name, details);
          },
          failure: () => {
            if (controller.onFailure(openNative, isActive)) {
              publish(recoveryTrigger(absolutePath));
            }
          },
        },
        this.fsw.lifecycle.abortController.signal
      );
    if (!controller.start(openNative)) return;
    return () => controller.close();
  }

  /**
   * Watch a followed file symlink through the target's parent directory.
   * macOS also starts a one-shot exact-target fallback: FSEvents can omit the
   * first directory callback immediately after a subscription is established.
   */
  subscribeMappedFile(
    logicalPath: string,
    targetPath: string,
    helper: WatchHelper,
    depth: number,
    useExactFallback: boolean = isMacos
  ): (() => void | Promise<void>) | undefined {
    if (this.fsw.options.backendCapabilities.polling) return;
    const targetDirectory = sp.dirname(targetPath);
    const targetKey = logicalPathKey(targetPath);
    const logicalParent = sp.dirname(logicalPath);
    const generation = this.fsw.lifecycle.generation;
    const directoryController = new NativeRetryController();
    let mode: MappedFileMode = { kind: 'directory-only' };
    const isActive = () =>
      mode.kind !== 'closed' &&
      this.fsw.lifecycle.isActive(generation) &&
      this.isHelperActive(helper, logicalPath);
    const matchesTarget = (relativePath: string | null): boolean => {
      if (relativePath === null) return true;
      const candidate = sp.isAbsolute(relativePath)
        ? relativePath
        : sp.resolve(targetDirectory, relativePath);
      const candidateKey = logicalPathKey(candidate);
      return isWindows
        ? candidateKey.toLowerCase() === targetKey.toLowerCase()
        : candidateKey === targetKey;
    };
    const publish = (source: 'directory' | 'exact', trigger: BackendTrigger): void => {
      if (trigger.kind !== 'native' || !matchesTarget(trigger.relativePath) || !isActive()) return;
      let awaitingEcho:
        | Extract<MappedFileMode, { kind: 'exact-fired-awaiting-dir-echo' }>
        | undefined;
      let recordEchoSnapshot:
        | Extract<MappedFileMode, { kind: 'exact-fired-awaiting-dir-echo' }>
        | undefined;
      if (source === 'directory') {
        if (mode.kind === 'dual-active') {
          const exact = mode.exact;
          mode = { kind: 'directory-only' };
          void exact.close();
        } else if (mode.kind === 'exact-fired-awaiting-dir-echo') {
          awaitingEcho = mode;
          mode = { kind: 'directory-only' };
        }
      } else {
        if (mode.kind !== 'dual-active') return;
        const exact = mode.exact;
        if (directoryController.hasSubscription) {
          recordEchoSnapshot = { kind: 'exact-fired-awaiting-dir-echo' };
          mode = recordEchoSnapshot;
        } else {
          mode = { kind: 'directory-only' };
        }
        void exact.close();
      }
      // Enqueued with `coalesce = false` on `logicalPath` so an `exact`
      // reconciliation always finishes populating `recordEchoSnapshot.snapshot`
      // before any queued `directory` echo reads `awaitingEcho.snapshot`.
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
          if (recordEchoSnapshot) {
            recordEchoSnapshot.snapshot = await this.mappedFileSnapshot(targetPath);
          }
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
          publish: (trigger: BackendTrigger): void => {
            if (source === 'directory') directoryController.onEvent();
            publish(source, trigger);
          },
          errHandler: this.reportError,
          rawEmitter: (event: 'rename' | 'change', relativePath: string | null): void => {
            if (
              (source === 'directory' || mode.kind === 'dual-active') &&
              matchesTarget(relativePath) &&
              isActive()
            ) {
              this.fsw.emitRaw(event, relativePath, { watchedPath: logicalPath });
            }
          },
          failure: (): void => {
            if (source === 'exact') {
              if (mode.kind === 'dual-active') mode = { kind: 'directory-only' };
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
    const exactSubscription = useExactFallback ? open('exact') : undefined;
    if (exactSubscription) {
      mode = { kind: 'dual-active', exact: exactSubscription };
    }
    if (!hasDirectory && !exactSubscription) return;
    return async () => {
      if (mode.kind === 'closed') return;
      const exact = mode.kind === 'dual-active' ? mode.exact : undefined;
      mode = { kind: 'closed' };
      await Promise.allSettled([directoryController.close(), exact?.close()]);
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

  /**
   * macOS can follow an exact symlink handle and miss the link's own removal.
   * Check only link existence so target-directory activity stays invisible when
   * followSymlinks is disabled.
   */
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

  /**
   * Map one backend notification into a logical candidate and serialize its
   * filesystem reconciliation in the owning watcher instance.
   */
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
    const rootKey = logicalPathKey(queueScope);
    const candidateKey = logicalPathKey(candidate);
    return this.fsw.reconciliation.enqueue(
      rootKey,
      async () => {
        if (!isActive() || this.fsw.isUnwatched(candidateKey)) return;
        await reconcile(candidate);
      },
      coalesce ? candidateKey : false
    );
  }

  /**
   * Watch a file and emit add event if warranted.
   * @returns closer for the watcher instance
   */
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
  ): (() => void | Promise<void>) | undefined {
    if (this.fsw.closed) {
      return;
    }
    const dirname = sp.dirname(file);
    const basename = sp.basename(file);
    const parent = this.fsw.tree.getDirectory(dirname);

    // if the file is already being watched, do nothing
    if (parent.has(basename)) return;
    // kick off the watcher
    const watchesFile = watchResource && this.fsw.options.backendCapabilities.polling;
    let closer: (() => void | Promise<void>) | undefined;
    if (watchesFile) {
      const pathGeneration = this.fsw.capturePathGeneration();
      const isActive = () => this.fsw.isPathGenerationActive(file, pathGeneration);
      // A polled file whose path now holds a directory is gone, not changed. Its watched
      // parent or the wait for a requested root then adds the directory.
      const listener = async (_path: Path, current?: Stats) => {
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
        // A poll can return target stats. Check the current link as well as stats predicates.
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
        // An external target changing kind leaves the watched parent's mtime unchanged.
        if (wasSymlink && !isRoot && isActive()) {
          const linkHelper = priorWh?.fork(file);
          if (linkHelper) linkHelper.observationTrigger = undefined;
          await this.addPathOnce(file, false, linkHelper, depth);
        }
      };
      closer = this.subscribePath(file, listener, stats);
    }
    parent.add(basename);
    this.fsw.tree.recordObserved(file, stats, 'add', trigger, initialRecursive, retainObservation);

    // emit an add event if we're supposed to
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !this.fsw.isIgnored(file, stats)) {
      this.fsw.emitEvent(EV.ADD, file, stats);
    }

    return closer;
  }

  /**
   * Handle symlinks encountered while reading a dir.
   * @param entry returned by readdirp
   * @param directory path of dir being read
   * @param path of this item
   * @param item basename of this item
   * @returns true if no more processing is needed for this entry.
   */
  async handleSymlink(
    entry: EntryInfo,
    directory: string,
    path: Path,
    item: string,
    initialAdd: boolean,
    wh?: WatchHelper
  ): Promise<boolean | undefined> {
    if (this.fsw.closed || (wh && !this.isHelperActive(wh, path))) {
      return;
    }
    const full = logicalPathKey(entry.fullPath);
    const dir = this.fsw.tree.getDirectory(directory);

    if (!this.fsw.options.followSymlinks) {
      // watch symlink directly (don't follow) and detect changes
      let linkPath: string | Stats;
      try {
        linkPath = await readLinkOrReplacement(path);
      } catch (error) {
        if (!isMissingError(error) && (!wh || this.isHelperActive(wh, path)))
          this.reportError(error);
        return true;
      }

      if (this.fsw.closed || (wh && !this.isHelperActive(wh, path))) {
        return true;
      }
      if (typeof linkPath !== 'string') {
        // Let the scanner add the replacement with fresh stats and filters.
        // Removing a directly watched path already schedules its re-add.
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

    // don't follow the same symlink more than once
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
    // Normalize the directory name on Windows
    directory = sp.join(directory, '');

    const directoryKey = logicalPathKey(directory);
    const previous = this.fsw.tree.getDirectory(wh.watchPath);
    const current = new Set<string>();
    const rescan = listed !== undefined && listed.hasListing();
    if (rescan) listed.prepareRescan();

    // Only a requested child may reach user predicates in a targeted scan.
    const filterEntry = (entry: EntryInfo) =>
      (target === undefined || entry.path === target) && wh.filterEntry(entry);
    const stream = this.fsw.createScanStream(directory, {
      preFilter: target === undefined ? undefined : (entry) => entry.path === target,
      fileFilter: filterEntry,
      directoryFilter: filterEntry,
    });
    if (!stream) return;
    const scan = consumeDirectoryStream(stream, (entry) => {
      if (!this.isHelperActive(wh, directory)) return;
      const stats = entry.stats;
      if (!stats) return;
      const item = entry.path;
      let path = sp.join(directory, item);
      if (!this.isHelperActive(wh, path)) return;
      current.add(item);

      // The parent can be scanned before the replaced file's own poll: drop the file
      // first, so the directory now at its path is added.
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
        let resolvingSymlinkKey: string | undefined;
        if (stats.isSymbolicLink()) {
          if (await this.handleSymlink(entry, directory, path, item, initialAdd, wh)) {
            return;
          }
          resolvingSymlinkKey = logicalPathKey(entry.fullPath);
        }

        try {
          if (!this.isHelperActive(wh, path)) return;
          // Files that present in current directory snapshot
          // but absent in previous are added to watch list and
          // emit `add` event.
          if (shouldAdd || !previous.has(item)) {
            // ensure relativeness of path is preserved in case of watcher reuse
            path = sp.join(dir, sp.relative(dir, path));

            await this.addPathOnce(path, initialAdd, wh, depth + 1);
          }
        } finally {
          if (resolvingSymlinkKey) this.fsw.tree.resolvingSymlinks.delete(resolvingSymlinkKey);
        }
      })();
    });

    return scan.then(async ({ complete, error, failures }) => {
      // Repeated overflows reuse this snapshot. Retain only the latest listing,
      // independently of whether a missing entry can be removed from the tree.
      if (rescan) listed.prune(current);
      failures.forEach(this.reportError);

      if (error) {
        if (isMissingError(error) && this.isHelperActive(wh, directory)) {
          const affectedPath = target ? sp.join(directory, target) : directory;
          let disappeared = false;
          let becameNonDirectory = false;
          try {
            const currentStats = target ? await lstat(affectedPath) : await stat(affectedPath);
            becameNonDirectory = !target && !currentStats.isDirectory();
          } catch (stateError) {
            if (isMissingError(stateError)) disappeared = true;
            else this.reportError(stateError);
          }

          if (target) {
            if (disappeared && previous.has(target)) this.fsw.removePath(directory, target);
          } else if (
            (disappeared || becameNonDirectory) &&
            this.fsw.tree.watched.has(directoryKey)
          ) {
            this.fsw.removePath(sp.dirname(directory), sp.basename(directory), true);
            if (becameNonDirectory) {
              await this.addPathOnce(directory, false, wh, depth);
            }
          }
        } else {
          this.reportError(error);
        }
      }
      if (!complete || !this.isHelperActive(wh, directory)) {
        return;
      }

      // Entries tracked but absent from this listing are removed only once
      // lstat confirms they are gone: another queue may have added them after
      // the listing, and readdirp reports unreadable entries as warnings.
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

  /**
   * Populate the logical directory tree beneath one native recursive watcher.
   * Regular entries are consumed synchronously from readdirp's stat-bearing
   * stream; only symlinks need the full per-path add machinery.
   */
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
    const remainingDepth = maxDepth === undefined ? undefined : maxDepth - baseDepth;
    const stream = fsw.createScanStream(dir, {
      fileFilter: (entry: EntryInfo) => wh.filterEntry(entry),
      directoryFilter: (entry: EntryInfo) =>
        !entry.stats?.isSymbolicLink() && wh.filterEntry(entry),
      depth: remainingDepth,
    });
    if (!stream) return;

    return consumeDirectoryStream(stream, (entry) => {
      if (!this.isHelperActive(wh, dir)) return;
      const stats = entry.stats;
      if (!stats) return;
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
            const entryDepth = baseDepth + entry.path.split(/[/\\]/).length;
            await this.addPathOnce(path, initialAdd, linkHelper, entryDepth);
          } finally {
            this.fsw.tree.resolvingSymlinks.delete(full);
          }
        })();
      }

      const parent = fsw.tree.getDirectory(directory);
      if (parent.has(item)) {
        // A rescan stands in for invalidations the backend dropped, so it also
        // reports writes to files whose recorded stat fact no longer matches.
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

  /**
   * Reconcile a whole recursive root after an invalidation that names no path
   * (a backend buffer overflow) or a replay buffer overflow. A shallow root
   * listing would miss every change below the first level.
   */
  async rescanRecursiveTree(dir: string, wh: WatchHelper, baseDepth: number): Promise<void> {
    const rescan: RecursiveRescan = { seen: new Set(), directories: [dir], complete: false };
    await this.scanRecursiveTree(dir, false, wh, baseDepth, rescan);
    if (!rescan.complete || !this.isHelperActive(wh, dir)) return;
    // Only fully listed real directories can prove that a child is gone;
    // symlinked and ignored subtrees are not descended into.
    const missing: string[] = [];
    for (const directory of rescan.directories) {
      for (const item of this.fsw.tree.peekDirectory(directory)?.getChildren() ?? []) {
        const path = sp.join(directory, item);
        if (!rescan.seen.has(logicalPathKey(path))) missing.push(path);
      }
    }
    missing.sort((left, right) => left.length - right.length);
    for (const path of missing) {
      const entry = this.fsw.tree.peekDirectory(sp.dirname(path));
      // An ancestor removed earlier in this pass already took its subtree.
      if (entry?.has(sp.basename(path))) {
        await this.removeIfMissing(wh, sp.dirname(path), sp.basename(path), entry);
      }
    }
  }

  isHelperActive(wh: WatchHelper, path: string = wh.watchPath): boolean {
    return this.fsw.isPathGenerationActive(path, wh.pathGeneration);
  }

  private candidateDepth(root: string, candidate: string): number {
    const relative = sp.relative(root, candidate);
    return relative ? relative.split(sp.sep).length : 0;
  }

  private async populateAncestry(wh: WatchHelper, root: string, directory: string): Promise<void> {
    if (!this.fsw.options.followSymlinks) return;
    const relative = sp.relative(root, directory);
    if (!relative) return;
    const parts = relative.split(sp.sep);
    let ancestor = root;
    for (const part of parts) {
      ancestor = sp.join(ancestor, part);
      try {
        wh.realpathAncestry.add(logicalPathKey(await fsrealpath(ancestor)));
      } catch {
        wh.realpathAncestry.add(logicalPathKey(ancestor));
      }
    }
  }

  private async hasIgnoredUntrackedAncestor(root: string, candidate: string): Promise<boolean> {
    const relative = sp.relative(root, candidate);
    if (!relative) return false;
    const parts = relative.split(sp.sep);
    let ancestor = root;
    for (let index = 0; index < parts.length - 1; index++) {
      ancestor = sp.join(ancestor, parts[index]);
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
        let targetStats: Stats;
        try {
          targetStats = await stat(ancestor);
        } catch (error) {
          if (isMissingError(error)) return false;
          this.reportError(error);
          return true;
        }
        if (this.fsw.isIgnored(ancestor, targetStats)) {
          this.removeIgnoredCandidate(root, ancestor);
          return true;
        }
      }
    }
    return false;
  }

  private candidateIgnored(root: string, candidate: string, stats?: Stats): boolean {
    const relative = sp.relative(root, candidate);
    let ancestor = root;
    if (this.fsw.isIgnored(ancestor)) return true;
    if (relative) {
      const parts = relative.split(sp.sep);
      for (let index = 0; index < parts.length - 1; index++) {
        ancestor = sp.join(ancestor, parts[index]);
        if (this.fsw.isIgnored(ancestor)) return true;
      }
    }
    return this.fsw.isIgnored(candidate, stats);
  }

  private removeIgnoredCandidate(root: string, candidate: string): void {
    if (candidate === root) return;
    const parentPath = sp.dirname(candidate);
    const item = sp.basename(candidate);
    if (this.fsw.tree.peekDirectory(parentPath)?.has(item)) {
      this.fsw.removePath(parentPath, item);
    }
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
      if (ancestor === root) return missing;
      const parent = sp.dirname(ancestor);
      if (parent === ancestor) return missing;
      ancestor = parent;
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
    // An exact subscription observes one path inside `root`; an untracked or
    // unreadable candidate never justifies scanning its siblings.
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
      // lstat(candidate) still follows intermediate links. A recursive backend
      // can report a nested name before reporting the replaced directory.
      const parts = sp.relative(root, candidate).split(sp.sep);
      let ancestor = root;
      try {
        for (const part of parts) {
          if ((await lstat(ancestor)).isSymbolicLink()) return;
          ancestor = sp.join(ancestor, part);
        }
      } catch (error) {
        if (!isMissingError(error)) {
          this.reportError(error);
          return;
        }
        // Continue with the normal missing-path reconciliation below.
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

    let stats: Stats;
    try {
      stats = await lstat(candidate);
    } catch (error) {
      if (!isMissingError(error)) {
        this.reportError(error);
        if (exact) return;
        const ancestor = candidate === root ? root : sp.dirname(candidate);
        const ancestorDepth = Math.max(0, baseDepth + this.candidateDepth(root, ancestor));
        await this.readDirectory(
          ancestor,
          false,
          helper().fork(ancestor),
          undefined,
          ancestor,
          ancestorDepth
        );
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
      if (fsw.tree.getDirectory(parentPath).has(item)) {
        fsw.removePath(parentPath, item);
      } else if (!exact) {
        await this.readDirectory(
          parentPath,
          false,
          helper().fork(parentPath),
          undefined,
          parentPath,
          Math.max(0, baseDepth + this.candidateDepth(root, parentPath))
        );
      }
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
      // A nameless invalidation of a recursive root can stand for any change in the tree.
      if (rootHelper.recursiveRoot === root) {
        await this.rescanRecursiveTree(root, helper(), baseDepth);
      } else {
        await this.readDirectory(root, false, helper(), undefined, root, baseDepth);
      }
      return;
    }

    const parentPath = sp.dirname(candidate);
    const item = sp.basename(candidate);
    let parent = fsw.tree.peekDirectory(parentPath);
    if (!parent) {
      if (parentPath !== root) {
        // A recursive watch can report a descendant first while an ancestor directory
        // is still tracked as the file it replaced. Walk up to that tracked ancestor
        // and replace it, which scans its subtree too.
        let ancestor = parentPath;
        while (ancestor !== root) {
          const ancestorParent = sp.dirname(ancestor);
          if (ancestorParent === ancestor) break;
          const ancestorParentEntry = fsw.tree.peekDirectory(ancestorParent);
          if (ancestorParentEntry?.has(sp.basename(ancestor))) {
            if (!fsw.tree.symlinkPaths.has(logicalPathKey(ancestor))) {
              await this.reconcileNativeTrigger(root, rootHelper, trigger, ancestor, baseDepth);
              return;
            }
            break;
          }
          if (ancestorParentEntry) break;
          ancestor = ancestorParent;
        }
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
      // Reapply stat predicates and use the normal file or directory transition.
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
        const previousKind = fsw.tree.observed.get(logicalKey)?.kind;
        const isRoot = fsw.isRoot(candidate);
        fsw.removePath(parentPath, item, previousKind === 'directory');
        // removePath already re-arms a directly watched root via rewatchMissingPath.
        if (isRoot || !currentTarget || !this.isHelperActive(rootHelper, candidate)) return;
        const linkHelper = helper().fork(candidate);
        linkHelper.recursiveRoot = undefined;
        await this.populateAncestry(linkHelper, root, parentPath);
        if (!this.isHelperActive(rootHelper, candidate)) return;
        await this.addPathOnce(candidate, false, linkHelper, depth);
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
          const linkHelper = helper().fork(candidate);
          linkHelper.recursiveRoot = undefined;
          await this.populateAncestry(linkHelper, root, parentPath);
          if (!this.isHelperActive(rootHelper, candidate)) return;
          await this.addPathOnce(candidate, false, linkHelper, depth);
        }
        return;
      }
      if (!tracked) {
        const linkHelper = helper().fork(candidate);
        linkHelper.recursiveRoot = undefined;
        await this.populateAncestry(linkHelper, root, parentPath);
        if (!this.isHelperActive(rootHelper, candidate)) return;
        await this.addPathOnce(candidate, false, linkHelper, depth);
      } else if (!fsw.tree.watched.has(logicalKey)) {
        fsw.emitEvent(EV.CHANGE, candidate, stats);
      }
      return;
    }

    if (stats.isDirectory()) {
      const directoryHelper = helper().fork(candidate);
      const initialCreate = fsw.tree.consumeInitialCreate(
        candidate,
        stats,
        trigger,
        fsw.options.ignoreInitial
      );
      if (initialCreate !== undefined) {
        if (initialCreate) {
          fsw.closePath(candidate, true);
          await this.addPathOnce(candidate, false, directoryHelper, depth);
        }
        return;
      }
      const wasFile = tracked && !fsw.tree.watched.has(logicalPathKey(candidate));
      if (!tracked) {
        await this.addPathOnce(candidate, false, directoryHelper, depth);
      } else if (wasFile || fsw.tree.replacedSinceObserved(candidate, stats)) {
        // A file became a directory, or the directory was deleted and recreated before
        // this callback ran (an inode-bound handle still watches the old one): replace
        // the whole entry. removePath already re-arms a directly watched root.
        const isRoot = fsw.isRoot(candidate);
        fsw.removePath(parentPath, item, !wasFile);
        if (!isRoot && this.isHelperActive(rootHelper, candidate)) {
          await this.addPathOnce(candidate, false, directoryHelper, depth);
        }
      } else if (maxDepth === undefined || depth <= maxDepth) {
        await this.readDirectory(candidate, false, directoryHelper, undefined, candidate, depth);
      }
      return;
    }

    if (!tracked) {
      await this.addPathOnce(candidate, false, helper(), depth);
    } else if (fsw.tree.watched.has(logicalPathKey(candidate))) {
      // A tracked directory was replaced by a file before its removal callback ran.
      const isRoot = fsw.isRoot(candidate);
      fsw.removePath(parentPath, item, true);
      if (!isRoot && this.isHelperActive(rootHelper, candidate)) {
        await this.addPathOnce(candidate, false, helper(), depth);
      }
    } else if (!fsw.tree.isDuplicateObservation(candidate, stats, trigger)) {
      fsw.emitEvent(EV.CHANGE, candidate, stats);
    }
  }

  /**
   * Keep a Windows parent handle for a directly watched directory. Windows can
   * silently retire the directory's own handle when an empty root is removed;
   * its parent still receives the namespace transition and can reconcile it.
   */
  watchRootParent(dir: string, wh: WatchHelper): (() => void | Promise<void>) | undefined {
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
    const publish = (trigger: BackendTrigger): void => {
      if (trigger.kind !== 'native' || !matchesRoot(trigger.relativePath) || !isActive()) return;
      void this.reconcileBackendTrigger(
        dir,
        false,
        trigger,
        async () => {
          let rootStats: Stats;
          try {
            rootStats = await lstat(dir);
          } catch (error) {
            if (isMissingError(error)) {
              this.fsw.removePath(parentPath, sp.basename(dir), true);
            } else {
              this.reportError(error);
            }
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
    };
    const subscription = setFsWatchListener(
      parentPath,
      sp.resolve(parentPath),
      { persistent: this.fsw.options.persistent },
      {
        publish,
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
  ): Promise<(() => void | Promise<void>) | false | undefined> {
    const fsw = this.fsw;
    const generation = fsw.lifecycle.generation;
    const rootKey = logicalPathKey(dir);
    const session = new DirectoryInitSession<NativeTrigger>();
    const fallbackClosers: Array<() => void | Promise<void>> = [];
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

    const handleFailure = (error: unknown): void => {
      if (!acceptsTrigger()) return;
      const mode = session.beginRecovery(error);
      if (!mode) return;
      fsw.tree.recursiveRoots.delete(rootKey);
      if (mode === 'immediate') {
        recovery = fsw.reconciliation.enqueue(dir, () => establishFallback(error), false);
      }
    };
    const processTrigger = (trigger: NativeTrigger): void => {
      if (!acceptsTrigger()) return;
      if (session.isInitializing) {
        if (trigger.relativePath !== null) {
          const candidate = resolveRecursiveCandidate(dir, trigger.relativePath);
          if (candidate && (fsw.isUnwatched(candidate) || this.candidateIgnored(dir, candidate))) {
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
    };

    const result = subscribeRecursiveNative(
      dir,
      fsw.options.persistent,
      {
        publish: processTrigger,
        failure: handleFailure,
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
      await Promise.allSettled(fallbackClosers.map((closer) => closer()));
    };

    try {
      await this.scanRecursiveTree(dir, initialAdd, wh, depth);
      if (!session.deferredFailure) {
        const replayOutcome = await session.replayAndGoLive(
          () => acceptsTrigger(),
          async () => {
            // Collapse to one tree rescan; triggers arriving during it are
            // buffered again and replayed instead of being discarded.
            const overflowTrigger: NativeTrigger = {
              kind: 'native',
              resource: subscription!.resource,
              rawEvent: EV.CHANGE,
              relativePath: null,
              sequence: Number.MAX_SAFE_INTEGER,
              observedAt: backendNow(),
            };
            await this.reconcileBackendTrigger(
              dir,
              true,
              overflowTrigger,
              () => this.reconcileNativeTrigger(dir, wh, overflowTrigger),
              () => acceptsTrigger(),
              false
            );
          },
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
        if (replayOutcome.kind === 'deferred-overflow') {
          const overflowTrigger: NativeTrigger = {
            kind: 'native',
            resource: subscription!.resource,
            rawEvent: EV.CHANGE,
            relativePath: null,
            sequence: Number.MAX_SAFE_INTEGER,
            observedAt: backendNow(),
          };
          void this.reconcileBackendTrigger(
            dir,
            true,
            overflowTrigger,
            () =>
              acceptsTrigger() ? this.reconcileNativeTrigger(dir, wh, overflowTrigger) : undefined,
            () => acceptsTrigger(),
            true
          );
        }
      }
      if (session.deferredFailure) {
        // A failure while scanning or replaying enqueued no recovery; there is
        // no live handle to recover into, so fall back now.
        await establishFallback(session.deferredFailure.error);
      }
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

  /**
   * A recursive root that falls back to per-directory handles already tracks
   * every subdirectory, so the fallback scan sees none of them as new. Give
   * each its own subscription; existing entries emit nothing.
   */
  private async subscribeTrackedDirectories(
    root: string,
    wh: WatchHelper,
    baseDepth: number
  ): Promise<void> {
    const fsw = this.fsw;
    const absoluteRoot = sp.resolve(root);
    const needsSubscription = (path: string): boolean => {
      const key = logicalPathKey(path);
      return (
        this.isHelperActive(wh, path) &&
        !fsw.lifecycle.closers.has(key) &&
        !fsw.tree.symlinkPaths.has(key) &&
        (fsw.tree.peekDirectory(sp.dirname(path))?.has(sp.basename(path)) ?? false)
      );
    };
    const directories = [...fsw.tree.watched.values()]
      .filter((entry) => isStrictlyInside(absoluteRoot, entry.path))
      // Keep the root's spelling so events stay relative when the root was.
      .map((entry) => sp.join(root, sp.relative(absoluteRoot, entry.path)))
      .filter(needsSubscription)
      .sort((left, right) => left.length - right.length);
    let next = 0;
    const subscribeNext = async (): Promise<void> => {
      while (next < directories.length) {
        const directory = directories[next++];
        if (!needsSubscription(directory)) continue;
        await this.addPathOnce(
          directory,
          false,
          wh,
          baseDepth + this.candidateDepth(root, directory)
        );
      }
    };
    const workers = Math.min(FALLBACK_SUBSCRIBE_CONCURRENCY, directories.length);
    await Promise.all(Array.from({ length: workers }, subscribeNext));
  }

  /**
   * Observe a single child inside `dir` (either a directly watched symlink via
   * `wh.linkParent`, or a missing root / missing ancestor of `ownerPath`).
   * Siblings are never scanned.
   */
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
      active &&
      this.isHelperActive(wh, checkPath) &&
      (wh.linkParent || this.isHelperActive(wh, owner));
    const rewatchOwner = (): void => {
      if (isWaitActive(targetPath)) {
        this.fsw.rewatchMissingPath(owner);
      }
    };
    const removeObserved = (dirPath: string): void => {
      if (!isIntermediate && this.fsw.tree.getDirectory(dirPath).has(target)) {
        this.fsw.removePath(dirPath, target);
      }
      rewatchOwner();
    };
    const matchesTarget = (candidate: string): boolean =>
      candidate === dir ||
      (isWindows
        ? sp.basename(candidate).toLowerCase() === target.toLowerCase()
        : sp.basename(candidate) === target);
    const checkDirectoryExists = async (dirPath: string): Promise<boolean> => {
      try {
        const linkStats = await lstat(dirPath);
        const currentStats =
          linkStats.isSymbolicLink() && this.fsw.options.followSymlinks
            ? await stat(dirPath)
            : linkStats;
        return currentStats.isDirectory();
      } catch (error) {
        if (!isMissingError(error)) this.reportError(error);
        return false;
      }
    };
    const checkIntermediateAncestor = async (initialCheck: boolean): Promise<void> => {
      let targetStats: Stats;
      try {
        const linkStats = await lstat(targetPath);
        targetStats =
          linkStats.isSymbolicLink() && this.fsw.options.followSymlinks
            ? await stat(targetPath)
            : linkStats;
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
      if (initialCheck) {
        steppedDown = true;
      } else {
        rewatchOwner();
      }
    };
    const observeDirectory = async (
      dirPath: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ): Promise<void> => {
      if (!isWaitActive(dirPath)) return;
      if (trigger.kind === 'poll' && !currentStats?.isDirectory()) {
        removeObserved(dirPath);
        return;
      }
      if (trigger.kind === 'native' && !(await checkDirectoryExists(dirPath))) {
        if (isWaitActive(dirPath)) removeObserved(dirPath);
        return;
      }
      if (isIntermediate) {
        await checkIntermediateAncestor(false);
        return;
      }
      await this.readDirectory(dirPath, false, wh, target, dir, depth);
    };
    const reconcile = (
      candidate: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ): Promise<void> | undefined => {
      if (!isWaitActive(candidate)) return;
      if (trigger.kind === 'native') {
        if (matchesTarget(candidate)) {
          if (isIntermediate) {
            return (async () => {
              if (
                (candidate === dir || trigger.relativePath === null) &&
                !(await checkDirectoryExists(dir))
              ) {
                if (isWaitActive(dir)) removeObserved(dir);
                return;
              }
              await checkIntermediateAncestor(false);
            })();
          }
          return this.reconcileNativeTrigger(dir, wh, trigger, targetPath, depth, {
            onRootMissing: rewatchOwner,
          });
        }
        // A link parent is watched solely for the link's own retarget/removal.
        // Ignore sibling notifications; only check whether the parent itself vanished
        // when the OS reports the parent's own name or a nameless event.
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
      // A directly watched symlink can vanish between subscribing to its target
      // and subscribing to its parent; check directly without re-entering its queue.
      try {
        await lstat(targetPath);
      } catch (error) {
        if (isMissingError(error) && isWaitActive(targetPath)) {
          removeObserved(dir);
        } else if (!isMissingError(error)) {
          this.reportError(error);
        }
      }
    } else if (isIntermediate) {
      await checkIntermediateAncestor(true);
      if (steppedDown) {
        active = false;
        await backendCloser();
        return 'retry-root';
      }
    } else {
      // The target may have appeared after the caller's failed lstat and
      // before this subscription existed; nothing would report it.
      const check = recoveryTrigger(sp.resolve(dir));
      await this.fsw.reconciliation.enqueue(
        owner,
        async () => {
          if (!isWaitActive(targetPath)) return;
          if (this.fsw.tree.getDirectory(dir).has(target)) return;
          await reconcile(targetPath, undefined, check);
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

  /**
   * Read directory to add / remove files from `@watched` list and re-read it on change.
   * @param dir fs path
   * @param stats
   * @param initialAdd
   * @param depth relative to user-supplied path
   * @param target child path targeted for watch
   * @param wh Common watch helpers for this path
   * @param ownerPath requested root owning a climbed missing-path wait
   * @returns closer for the watcher instance.
   */
  async handleDirectory(
    dir: string,
    stats: Stats,
    initialAdd: boolean,
    depth: number,
    target: string | undefined,
    wh: WatchHelper,
    ownerPath?: string
  ): Promise<DirectoryWatchOutcome> {
    if (!this.isHelperActive(wh, dir)) return;
    const oDepth = this.fsw.options.depth;
    if (target) {
      this.fsw.tree.getDirectory(dir);
      if (oDepth != null && depth > oDepth) return;
      return this.watchTargetedChild(dir, stats, depth, target, wh, ownerPath);
    }

    const parentDir = this.fsw.tree.getDirectory(sp.dirname(dir));
    const tracked = parentDir.has(sp.basename(dir));
    if (!(initialAdd && this.fsw.options.ignoreInitial) && !tracked) {
      this.fsw.emitEvent(EV.ADD_DIR, dir, stats);
    }

    // ensure dir is tracked (harmless if redundant)
    parentDir.add(sp.basename(dir));
    this.fsw.tree.getDirectory(dir);
    // Always retain the directory's identity so a delete-and-recreate that
    // outpaces its callbacks can be told apart from a content change.
    this.fsw.tree.recordObserved(
      dir,
      stats,
      tracked ? undefined : 'add',
      wh.observationTrigger,
      initialAdd && Boolean(wh.recursiveRoot),
      true
    );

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

    type BufferedDirectoryTrigger = { path: string; stats?: Stats; trigger: BackendTrigger };
    const session = new DirectoryInitSession<BufferedDirectoryTrigger>();
    const replayCreates = new Set<string>();
    // Identities of the files listed while initializing: a re-listing after a
    // buffer overflow compares with them to report dropped writes.
    // Polled files report their own writes.
    let listed: ListedFileSnapshots | undefined = !this.fsw.options.backendCapabilities.polling
      ? new ListedFileSnapshots()
      : undefined;
    // FSEvents can drop the first callbacks after a stream starts while later
    // ones arrive, so the first live callback also rescans the directory.
    let rescanOnFirstCallback = isMacos;
    const isActive = (path: string = dir): boolean =>
      session.acceptsTrigger && this.isHelperActive(wh, path);
    const observeDirectory = async (
      dirPath: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ): Promise<void> => {
      if (!isActive(dirPath)) return;
      if (trigger.kind === 'poll' && !currentStats?.isDirectory()) {
        this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
        return;
      }
      if (this.fsw.isIgnored(dirPath)) {
        this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
        return;
      }

      if (trigger.kind === 'native') {
        let observedStats: Stats;
        try {
          const linkStats = await lstat(dirPath);
          observedStats =
            linkStats.isSymbolicLink() && this.fsw.options.followSymlinks
              ? await stat(dirPath)
              : linkStats;
        } catch (error) {
          if (isMissingError(error)) {
            this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
          } else {
            this.reportError(error);
          }
          return;
        }

        if (!observedStats.isDirectory()) {
          this.fsw.removePath(sp.dirname(dirPath), sp.basename(dirPath), true);
          await this.addPathOnce(dirPath, false, wh, depth);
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
    const reconcile = (
      candidate: string,
      currentStats: Stats | undefined,
      trigger: BackendTrigger
    ): Promise<void> | undefined => {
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
    };

    const rootParentCloser = depth === 0 ? this.watchRootParent(dir, wh) : undefined;
    let closer = this.subscribePath(
      dir,
      reconcile,
      stats.isDirectory() ? stats : undefined,
      true,
      dir
    );

    try {
      await this.readDirectory(dir, initialAdd, wh, undefined, dir, depth, listed);
      const replayOutcome = await session.replayAndGoLive(
        () => !this.fsw.closed && isActive(dir),
        async (overflow) => {
          // Triggers arriving during the bulk rescan are buffered again and
          // replayed after it instead of being discarded with this overflow.
          await observeDirectory(dir, overflow.stats, overflow.trigger);
        },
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
            () => {
              if (event.trigger.kind === 'native') {
                return this.reconcileNativeTrigger(dir, wh, event.trigger, event.path, depth);
              }
              return observeDirectory(dir, event.stats, event.trigger);
            },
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

    if (!this.isHelperActive(wh, dir)) {
      session.close();
      if (closer) await closer();
      if (rootParentCloser) await rootParentCloser();
      return;
    }
    if (closer || rootParentCloser) {
      const backendClosers = [closer, rootParentCloser].filter(
        (candidate): candidate is () => void | Promise<void> => candidate !== undefined
      );
      closer = async () => {
        if (!session.close()) return;
        await Promise.allSettled(backendClosers.map((backendCloser) => backendCloser()));
      };
    }
    return closer;
  }

  /** Observe a directly watched symlink through its parent, filtered to the link's name. */
  private async watchLinkParent(
    wh: WatchHelper,
    initialAdd: boolean,
    depth: number
  ): Promise<(() => void | Promise<void>) | undefined> {
    const parent = sp.dirname(wh.watchPath);
    const parentStats = await stat(parent);
    const parentHelper = this.fsw.createHelper(parent);
    parentHelper.pathGeneration = wh.pathGeneration;
    parentHelper.linkParent = true;
    const closer = await this.handleDirectory(
      parent,
      parentStats,
      initialAdd,
      depth,
      sp.basename(wh.watchPath),
      parentHelper
    );
    return typeof closer === 'function' ? closer : undefined;
  }

  /**
   * Handle added file, directory, or glob pattern.
   * Delegates call to handleFile / handleDirectory after checks.
   * @param path to file or ir
   * @param initialAdd was the file added at watch instantiation?
   * @param priorWh depth relative to user-supplied path
   * @param depth Child path actually targeted for watch
   * @param target Child path actually targeted for watch
   */
  async addRoot(
    path: string,
    initialAdd: boolean,
    pathGeneration: number,
    target?: string
  ): Promise<void> {
    const requestedRoot = target ? sp.join(path, target) : path;
    let candidate = path;
    let childTarget = target;
    const generation = this.fsw.lifecycle.generation;
    let retries = 0;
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
    if (this.fsw.isIgnored(path) || this.fsw.closed) {
      return 'complete';
    }

    const wh = priorWh ? priorWh.fork(path) : this.fsw.createHelper(path);
    if (!priorWh && pathGeneration !== undefined) wh.pathGeneration = pathGeneration;

    if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
      return 'complete';
    }

    // evaluate what is at the path we're being asked to watch
    try {
      let linkStats = await lstat(wh.watchPath);
      if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
        return 'complete';
      }
      if (this.fsw.isIgnored(wh.watchPath, linkStats)) {
        return 'complete';
      }

      const follow = this.fsw.options.followSymlinks;
      let linkTarget: string | undefined;
      if (!follow && linkStats.isSymbolicLink()) {
        const result = await readLinkOrReplacement(wh.watchPath);
        if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
          return 'complete';
        }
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
        (!this.isHelperActive(wh) ||
          (ownerPath && !this.isHelperActive(wh, ownerPath)) ||
          this.fsw.isIgnored(wh.watchPath, stats))
      ) {
        return 'complete';
      }
      if (target !== undefined && !stats.isDirectory()) {
        return 'watch-parent';
      }
      let closer;
      if (stats.isDirectory()) {
        const absPath = logicalPathKey(path);
        const ancestryPath = followedTarget ?? (follow ? await fsrealpath(path) : path);
        const targetPath = followedTarget ?? path;
        const targetKey = logicalPathKey(ancestryPath);
        if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
          return 'complete';
        }
        // Explicit user-requested symlink roots and 1st-hop discovered symlinks
        // cannot amplify exponentially; only chained symlinks are bounded against DAG bombs.
        const expandsChainedSymlinkDir =
          isSymbolicLink &&
          priorWh !== undefined &&
          wh.symlinkDepth > 0 &&
          target === undefined &&
          (this.fsw.options.depth == null || depth <= this.fsw.options.depth);
        if (
          isSymbolicLink &&
          (wh.realpathAncestry.has(targetKey) ||
            (expandsChainedSymlinkDir &&
              !this.fsw.tree.canFollowSymlinkTarget(targetKey, absPath, wh.symlinkDepth)))
        ) {
          const parent = this.fsw.tree.getDirectory(sp.dirname(wh.watchPath));
          parent.add(sp.basename(wh.watchPath));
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
        if (wh.recursiveRoot && isSymbolicLink) {
          wh.recursiveRoot = undefined;
        }
        if (isSymbolicLink) {
          wh.recursiveDisabled = true;
          if (priorWh !== undefined) wh.symlinkDepth += 1;
        }
        if (expandsChainedSymlinkDir) {
          this.fsw.tree.registerFollowedSymlinkTarget(targetKey, absPath);
        }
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
          if (expandsChainedSymlinkDir) this.fsw.tree.unregisterFollowedSymlink(absPath);
          throw error;
        }
        if (dirOutcome === 'retry-root') {
          if (expandsChainedSymlinkDir) this.fsw.tree.unregisterFollowedSymlink(absPath);
          return 'retry-root';
        }
        closer = dirOutcome;
        if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
          if (expandsChainedSymlinkDir) this.fsw.tree.unregisterFollowedSymlink(absPath);
          if (closer) await closer();
          return 'complete';
        }
        // Only keep climbing when the directory actually vanished before it
        // could be subscribed; an existing unreadable/unwatchable directory
        // must stop instead of bouncing back via an intermediate ancestor.
        if (target && !closer) {
          if (expandsChainedSymlinkDir) this.fsw.tree.unregisterFollowedSymlink(absPath);
          try {
            const currentStats = await lstat(wh.watchPath);
            const effectiveStats =
              currentStats.isSymbolicLink() && follow ? await stat(wh.watchPath) : currentStats;
            if (effectiveStats.isDirectory()) return 'complete';
          } catch (error) {
            if (!isMissingError(error)) return 'complete';
          }
          return 'watch-parent';
        }
        // Preserve this symlink's target path before subscribing to its parent so
        // an immediate parent callback cannot misclassify setup as a retarget.
        if (isSymbolicLink) {
          this.fsw.tree.symlinkPaths.set(absPath, targetPath);
        }
        // The directory handle follows the link, so only the link's own parent
        // reports a retarget. watchRootParent covers per-directory Windows, and an
        // unreadable parent cannot be watched but must not fail the directory.
        const { polling, perDirectory } = this.fsw.options.backendCapabilities;
        if (
          isSymbolicLink &&
          !priorWh &&
          !target &&
          !polling &&
          !(isWindows && perDirectory) &&
          (await isReadable(sp.dirname(wh.watchPath)))
        ) {
          const directoryCloser = closer;
          const parentCloser = await this.watchLinkParent(wh, initialAdd, depth);
          closer = async () => {
            await Promise.allSettled([directoryCloser?.(), parentCloser?.()]);
          };
        }
      } else if (linkTarget !== undefined) {
        const retainsNativeFact =
          !this.fsw.options.backendCapabilities.polling && !wh.recursiveRoot && !priorWh;
        const fileCloser = this.handleFile(
          wh.watchPath,
          stats,
          initialAdd,
          !wh.recursiveRoot,
          wh.observationTrigger,
          initialAdd && Boolean(wh.recursiveRoot),
          retainsNativeFact,
          wh,
          depth
        );
        this.fsw.tree.symlinkPaths.set(logicalPathKey(path), linkTarget);
        if (wh.recursiveRoot) {
          return 'complete';
        }
        const parentCloser = await this.watchLinkParent(wh, initialAdd, depth);
        const deletionCloser = this.watchSymlinkDeletion(wh.watchPath);
        if (!this.isHelperActive(wh)) {
          if (fileCloser) await fileCloser();
          if (parentCloser) await parentCloser();
          if (deletionCloser) deletionCloser();
          return 'complete';
        }
        closer = async () => {
          await Promise.allSettled(
            [fileCloser, parentCloser, deletionCloser]
              .filter(
                (candidate): candidate is () => void | Promise<void> => candidate !== undefined
              )
              .map((backendCloser) => backendCloser())
          );
        };
      } else {
        if (followedTarget) {
          this.fsw.tree.symlinkPaths.set(logicalPathKey(path), followedTarget);
        }
        const retainsNativeFact =
          !this.fsw.options.backendCapabilities.polling && !wh.recursiveRoot && !priorWh;
        const fileCloser = this.handleFile(
          wh.watchPath,
          stats,
          initialAdd,
          !wh.recursiveRoot,
          wh.observationTrigger,
          initialAdd && Boolean(wh.recursiveRoot),
          retainsNativeFact,
          wh,
          depth
        );
        const targetPath = followedTarget ?? (retainsNativeFact ? wh.watchPath : undefined);
        // fs.watch cannot open sockets, FIFOs or devices on macOS (UNKNOWN), so
        // only regular files get the exact fallback; the parent still covers them.
        const targetCloser = targetPath
          ? this.subscribeMappedFile(wh.watchPath, targetPath, wh, depth, isMacos && stats.isFile())
          : undefined;
        let parentCloser: (() => void | Promise<void>) | undefined;
        if (retainsNativeFact && followedTarget) {
          parentCloser = await this.watchLinkParent(wh, initialAdd, depth);
        }
        const fileClosers = [fileCloser, targetCloser, parentCloser].filter(
          (candidate): candidate is () => void | Promise<void> => candidate !== undefined
        );
        closer =
          fileClosers.length === 0
            ? undefined
            : async () => {
                await Promise.allSettled(fileClosers.map((fileCloser) => fileCloser()));
              };
      }
      if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
        if (closer) await closer();
        return 'complete';
      }
      // A wait for a missing root belongs to that requested root, even after
      // climbing multiple missing ancestors, so unwatch() always closes it.
      const closerKey = ownerPath ?? (target ? sp.join(path, target) : path);
      if (closer) this.fsw.addPathCloser(closerKey, closer);
      return 'complete';
    } catch (error) {
      if (!this.isHelperActive(wh) || (ownerPath && !this.isHelperActive(wh, ownerPath))) {
        return 'complete';
      }
      this.fsw.handleError(error);
      return 'watch-parent';
    }
  }
}
