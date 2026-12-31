import type { FSWatcher as NativeFsWatcher, Stats, WatchEventType, WatchListener } from 'node:fs';
import { watch as fsWatch, lstatSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import * as sp from 'node:path';
import {
  type BackendResourceKey,
  type BackendStrategy,
  type BackendSubscription,
  type BackendTrigger,
  type ChokidarOptions,
  EVENTS,
  type FSWInstanceOptions,
  isLinux,
  isMacos,
  isMissingError,
  isRecursiveWatchUnsupported,
  isSameOrInside,
  isWindows,
  type MissingPollObservation,
  type NativeTrigger,
  type Path,
  type PollObservation,
  type PollTrigger,
  type Scheduler,
  statIdentity,
  type SchedulerTimer,
  type WatchHandlers,
} from './runtime.js';

export type SharedResourceLifecycle = 'ACTIVE' | 'RETIRING' | 'CLOSED';

export type SharedResourceState<Subscriber> = {
  readonly resource: BackendResourceKey;
  readonly generation: number;
  readonly subscribers: Set<Subscriber>;
  state: SharedResourceLifecycle;
};

let nextGeneration = 0;

export function allocateSharedResourceGeneration(): number {
  return ++nextGeneration;
}

/** Common ownership state for process-global backend handles. */
export function createSharedResourceState<Subscriber>(
  resource: BackendResourceKey,
  subscribers: Iterable<Subscriber> = []
): SharedResourceState<Subscriber> {
  return {
    resource,
    generation: allocateSharedResourceGeneration(),
    subscribers: new Set(subscribers),
    state: 'ACTIVE',
  };
}

export function attachSharedSubscriber<Subscriber>(
  resource: SharedResourceState<Subscriber>,
  subscriber: Subscriber
): boolean {
  if (resource.state !== 'ACTIVE') return false;
  resource.subscribers.add(subscriber);
  return true;
}

export function detachSharedSubscriber<Subscriber>(
  resource: SharedResourceState<Subscriber>,
  subscriber: Subscriber
): 'remaining' | 'last' | undefined {
  if (resource.state === 'CLOSED' || !resource.subscribers.delete(subscriber)) return;
  return resource.subscribers.size > 0 ? 'remaining' : 'last';
}

/**
 * Transitions an active resource to `RETIRING` and detaches it from its
 * registry so incoming subscribers open a fresh handle while final error
 * classification or teardown drains.
 */
export function retireSharedResource<Subscriber, Resource extends SharedResourceState<Subscriber>>(
  resource: Resource,
  registry?: Map<BackendResourceKey, Resource>
): boolean {
  if (resource.state !== 'ACTIVE') return false;
  resource.state = 'RETIRING';
  if (registry?.get(resource.resource) === resource) registry.delete(resource.resource);
  return true;
}

/** Invalidates exactly this resource generation and returns its subscribers. */
export function invalidateSharedResource<Subscriber>(
  resource: SharedResourceState<Subscriber>
): readonly Subscriber[] | undefined {
  if (resource.state === 'CLOSED') return;
  resource.state = 'CLOSED';
  const subscribers = [...resource.subscribers];
  resource.subscribers.clear();
  return subscribers;
}

type PersistentSubscriber = { persistent: boolean };
type SharedWatcherResource<Subscriber extends PersistentSubscriber> =
  SharedResourceState<Subscriber> & { watcher: NativeFsWatcher };

function reconfigureWatcherPersistence<Subscriber extends PersistentSubscriber>(
  resource: SharedWatcherResource<Subscriber>
): void {
  const persistent = [...resource.subscribers].some((subscriber) => subscriber.persistent);
  if (persistent) resource.watcher.ref();
  else resource.watcher.unref();
}

function invalidateWatcherResource<
  Subscriber extends PersistentSubscriber,
  Resource extends SharedWatcherResource<Subscriber>,
>(
  resource: Resource,
  registry: Map<BackendResourceKey, Resource>
): readonly Subscriber[] | undefined {
  const subscribers = invalidateSharedResource(resource);
  if (!subscribers) return;
  if (registry.get(resource.resource) === resource) registry.delete(resource.resource);
  resource.watcher.close();
  return subscribers;
}

function attachWatcherSubscriber<Subscriber extends PersistentSubscriber>(
  resource: SharedWatcherResource<Subscriber>,
  subscriber: Subscriber
): void {
  attachSharedSubscriber(resource, subscriber);
  reconfigureWatcherPersistence(resource);
}

function createWatcherSubscription<
  Subscriber extends PersistentSubscriber,
  Resource extends SharedWatcherResource<Subscriber>,
>(
  resource: Resource,
  subscriber: Subscriber,
  registry: Map<BackendResourceKey, Resource>
): BackendSubscription {
  let closed = false;
  return {
    resource: resource.resource,
    close: () => {
      if (closed) return;
      closed = true;
      const remaining = detachSharedSubscriber(resource, subscriber);
      if (remaining === 'remaining') reconfigureWatcherPersistence(resource);
      else if (remaining === 'last' && registry.get(resource.resource) === resource) {
        invalidateWatcherResource(resource, registry);
      }
    },
  };
}

export type BackendCapabilities = Readonly<{
  kind: BackendStrategy;
  polling: boolean;
  recursive: boolean;
  perDirectory: boolean;
}>;

export function selectBackend(
  options: Pick<ChokidarOptions, 'backend' | 'depth'>
): BackendCapabilities {
  const preferRecursive =
    options.backend === 'native-recursive' ||
    (options.backend === 'auto' && (isMacos || isWindows));
  const kind: BackendStrategy =
    options.backend === 'polling'
      ? 'polling'
      : preferRecursive && options.depth === undefined
        ? 'native-recursive-preferred'
        : 'native-per-directory';
  return Object.freeze({
    kind,
    polling: kind === 'polling',
    recursive: kind === 'native-recursive-preferred',
    perDirectory: kind === 'native-per-directory',
  });
}

type BackendHandlers = {
  publish: (trigger: BackendTrigger) => void;
  errHandler: WatchHandlers['errHandler'];
  rawEmitter: WatchHandlers['rawEmitter'];
  /** Native only: the shared handle was retired after a runtime error. */
  failure?: (error: unknown) => void;
};

const EV = EVENTS;
const POLL_DIRECTORY_RECHECK_DELAY = 1000;

/** Native resources use one process-global monotonic time domain. */
export function backendNow(): number {
  return performance.now();
}

function toNativeWatchPath(path: string): string {
  const nativePath = sp.normalize(path);
  if (!isWindows) return nativePath;
  try {
    // Node 24's Windows fs-event implementation compares long callback paths
    // with the spelling passed here. Logical/resource keys remain lexical.
    return realpathSync.native(nativePath);
  } catch {
    return nativePath;
  }
}

function projectNativeRelativePath(nativeRoot: string, relativePath: string | null): string | null {
  if (!isWindows || relativePath === null || !sp.isAbsolute(relativePath)) return relativePath;
  const root = sp.normalize(sp.toNamespacedPath(nativeRoot));
  const candidate = sp.normalize(sp.toNamespacedPath(relativePath));
  const projected = sp.relative(root, candidate);
  if (!isSameOrInside(root, candidate)) return relativePath;
  return projected || null;
}

// fs_watch helpers

// object to hold per-process fs_watch instances
// (may be shared across chokidar FSWatcher instances)

type NativeSubscriber = BackendHandlers & { watchedPath: string; persistent: boolean };

type NativeDirIdentity = {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
};

type LinuxSelfRemovalState =
  | { kind: 'disabled' }
  | { kind: 'idle'; identity: NativeDirIdentity; sameNamedChild: boolean }
  | { kind: 'checking'; identity: NativeDirIdentity; sameNamedChild: boolean };

export type FsWatchContainer = SharedResourceState<NativeSubscriber> & {
  watcher: NativeFsWatcher;
  sequence: number;
  selfRemoval: LinuxSelfRemovalState;
};

const FsWatchInstances = new Map<BackendResourceKey, FsWatchContainer>();

export type NativeWatchFactory = (
  path: string,
  options: { persistent: boolean | undefined },
  listener: WatchListener<string>
) => NativeFsWatcher;
function systemNativeWatchFactory(
  path: string,
  options: { persistent: boolean | undefined },
  listener: WatchListener<string>
): NativeFsWatcher {
  return fsWatch(path, options, listener);
}
let nativeWatchFactory = systemNativeWatchFactory;

type RecursiveNativeSubscriber = {
  watchedPath: string;
  persistent: boolean;
  publish: (trigger: NativeTrigger) => void;
  failure: (error: unknown) => void;
  rawEmitter: WatchHandlers['rawEmitter'];
};

type RecursiveNativeResource = SharedResourceState<RecursiveNativeSubscriber> & {
  watcher: NativeFsWatcher;
  sequence: number;
};

export type RecursiveSubscriptionResult =
  | { kind: 'subscribed'; subscription: BackendSubscription }
  | { kind: 'unsupported' }
  | { kind: 'failed'; error: unknown };

const RecursiveWatchInstances = new Map<BackendResourceKey, RecursiveNativeResource>();
let recursiveWatchUnsupported = false;
export type RecursiveWatchFactory = (
  path: string,
  options: { persistent: boolean; recursive: true },
  listener: WatchListener<string>
) => NativeFsWatcher;
function systemRecursiveWatchFactory(
  path: string,
  options: { persistent: boolean; recursive: true },
  listener: WatchListener<string>
): NativeFsWatcher {
  return fsWatch(path, options, listener);
}
let recursiveWatchFactory = systemRecursiveWatchFactory;

function failRecursiveResource(resource: RecursiveNativeResource, error: unknown): void {
  const subscribers = invalidateWatcherResource<RecursiveNativeSubscriber, RecursiveNativeResource>(
    resource,
    RecursiveWatchInstances
  );
  if (!subscribers) return;
  subscribers.forEach((subscriber) => subscriber.failure(error));
}

export function subscribeRecursiveNative(
  path: string,
  persistent: boolean,
  handlers: Omit<RecursiveNativeSubscriber, 'watchedPath' | 'persistent'>,
  signal: AbortSignal
): RecursiveSubscriptionResult {
  if (recursiveWatchUnsupported) return { kind: 'unsupported' };
  const resourceKey = sp.resolve(path) as BackendResourceKey;
  const subscriber: RecursiveNativeSubscriber = {
    ...handlers,
    watchedPath: path,
    persistent,
  };
  let resource = RecursiveWatchInstances.get(resourceKey);
  if (!resource) {
    let watcher: NativeFsWatcher;
    let created: RecursiveNativeResource | undefined;
    const nativePath = toNativeWatchPath(path);
    try {
      watcher = recursiveWatchFactory(
        nativePath,
        { persistent, recursive: true },
        (rawEvent, relativePath) => {
          const active = created;
          if (!active || active.state !== 'ACTIVE') return;
          // A late callback from a retired handle must not reach a replacement generation.
          if (RecursiveWatchInstances.get(resourceKey) !== active) return;
          const trigger: NativeTrigger = {
            kind: 'native',
            resource: resourceKey,
            rawEvent,
            relativePath: projectNativeRelativePath(nativePath, relativePath),
            sequence: ++active.sequence,
            observedAt: backendNow(),
          };
          active.subscribers.forEach((current) => {
            current.rawEmitter(rawEvent, relativePath, { watchedPath: current.watchedPath });
            current.publish(trigger);
          });
        }
      );
    } catch (error) {
      if (isRecursiveWatchUnsupported(error)) {
        recursiveWatchUnsupported = true;
        return { kind: 'unsupported' };
      }
      return { kind: 'failed', error };
    }
    created = resource = {
      ...createSharedResourceState<RecursiveNativeSubscriber>(resourceKey),
      watcher,
      sequence: 0,
    };
    RecursiveWatchInstances.set(resourceKey, resource);
    watcher.on(EV.ERROR, (error) => failRecursiveResource(resource!, error));
  }
  attachWatcherSubscriber(resource, subscriber);
  const subscription = createWatcherSubscription(resource, subscriber, RecursiveWatchInstances);
  if (signal.aborted) void subscription.close();
  return { kind: 'subscribed', subscription };
}

/**
 * Instantiates the fs_watch interface
 * @param path to be watched
 * @param options to be passed to fs_watch
 * @param listener main event handler
 * @param errHandler emits info about errors
 * @param emitRaw emits raw event data
 * @returns {NativeFsWatcher}
 */
function createFsWatchInstance(
  path: string,
  options: Partial<FSWInstanceOptions>,
  listener: WatchListener<string>,
  errHandler: WatchHandlers['errHandler']
): NativeFsWatcher | undefined {
  try {
    return nativeWatchFactory(
      path,
      {
        persistent: options.persistent,
      },
      listener
    );
  } catch (error) {
    errHandler(error);
    return undefined;
  }
}

/**
 * Publish one invalidation to subscribers of an exact native resource.
 */
function publishNativeTrigger(
  cont: FsWatchContainer,
  rawEvent: WatchEventType,
  relativePath: string | null,
  emitRaw: boolean,
  rawRelativePath = relativePath,
  allowRetiring = false
): void {
  if (cont.state === 'CLOSED') return;
  if (cont.state === 'RETIRING') {
    if (!allowRetiring) return;
  } else if (FsWatchInstances.get(cont.resource) !== cont) {
    return;
  }
  const trigger: NativeTrigger = {
    kind: 'native',
    resource: cont.resource,
    rawEvent,
    relativePath,
    sequence: ++cont.sequence,
    observedAt: backendNow(),
  };
  cont.subscribers.forEach((subscriber) => {
    if (emitRaw) {
      subscriber.rawEmitter(rawEvent, rawRelativePath, { watchedPath: subscriber.watchedPath });
    }
    subscriber.publish(trigger);
  });
}

function broadcastNativeError(cont: FsWatchContainer, error: unknown): void {
  if (cont.state === 'CLOSED') return;
  if (cont.state === 'ACTIVE' && FsWatchInstances.get(cont.resource) !== cont) return;
  cont.subscribers.forEach((subscriber) => subscriber.errHandler(error));
}

function closeFailedNativeResource(cont: FsWatchContainer, error: unknown): void {
  const subscribers = invalidateWatcherResource<NativeSubscriber, FsWatchContainer>(
    cont,
    FsWatchInstances
  );
  subscribers?.forEach((subscriber) => subscriber.failure?.(error));
}

async function handleNativeError(
  path: string,
  cont: FsWatchContainer,
  error: Error & { code: string }
): Promise<void> {
  // Detach from the registry before async classification so new subscribers
  // open a fresh handle instead of attaching to a dying one.
  if (!retireSharedResource(cont, FsWatchInstances)) return;
  // Workaround for https://github.com/joyent/node/issues/4337
  if (isWindows && error.code === 'EPERM') {
    try {
      const fd = await open(path, 'r');
      await fd.close();
      broadcastNativeError(cont, error);
    } catch {
      // ReadDirectoryChangesW reports a deleted watched directory as EPERM.
      // Turn that terminal backend failure into one final invalidation so
      // each subscriber can reconcile the path before the unusable shared
      // handle is discarded. If the path still exists, reconciliation is a
      // harmless refresh and preserves the historical error suppression.
      publishNativeTrigger(cont, 'rename', null, false, null, true);
    }
  } else {
    broadcastNativeError(cont, error);
  }
  closeFailedNativeResource(cont, error);
}

const LINUX_BIRTHTIME_AMBIGUITY_MS = 50;

function createLinuxSelfRemovalState(nativePath: string): LinuxSelfRemovalState {
  if (!isLinux) return { kind: 'disabled' };
  try {
    const info = statSync(nativePath, { bigint: true });
    if (!info.isDirectory()) return { kind: 'disabled' };
    let sameNamedChild = false;
    try {
      lstatSync(sp.join(nativePath, sp.basename(nativePath)));
      sameNamedChild = true;
    } catch {
      // No same-named child currently present.
    }
    return {
      kind: 'idle',
      identity: { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs },
      sameNamedChild,
    };
  } catch {
    return { kind: 'disabled' };
  }
}

/**
 * inotify reports a watched directory's own deletion (IN_DELETE_SELF, IN_IGNORED)
 * as `rename` of its basename, after which the handle is dead. When the directory
 * was recreated before this callback ran, ext4 can reuse the inode number; check
 * `(dev, ino, birthtimeNs)` and whether a same-named child was present so unlinking
 * an ordinary child sharing the parent's basename does not tear down the shared
 * handle and trigger full-directory rescans.
 */
async function retireIfSelfRemoved(cont: FsWatchContainer, nativePath: string): Promise<void> {
  if (cont.selfRemoval.kind !== 'idle') return;
  const { identity } = cont.selfRemoval;
  let { sameNamedChild } = cont.selfRemoval;
  cont.selfRemoval = { kind: 'checking', identity, sameNamedChild };
  try {
    try {
      await lstat(sp.join(nativePath, sp.basename(nativePath)));
      sameNamedChild = true;
      return;
    } catch (error) {
      if (!isMissingError(error)) return;
    }
    let current: import('node:fs').BigIntStats;
    try {
      current = await stat(nativePath, { bigint: true });
      if (!current.isDirectory()) return;
    } catch {
      // Deleted and not recreated: subscribers reconcile the removal themselves.
      return;
    }
    if (cont.state !== 'ACTIVE' || FsWatchInstances.get(cont.resource) !== cont) return;
    const hasBirth = identity.birthtimeNs !== 0n && current.birthtimeNs !== 0n;
    const identityChanged =
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      (hasBirth && current.birthtimeNs !== identity.birthtimeNs);
    if (!identityChanged) {
      if (sameNamedChild) {
        sameNamedChild = false;
        return;
      }
      // If birthtime is supported and the directory predates the coarse kernel
      // clock tick, an identical birthtime proves it was not recreated.
      if (
        hasBirth &&
        Date.now() - Number(identity.birthtimeNs / 1_000_000n) >= LINUX_BIRTHTIME_AMBIGUITY_MS
      ) {
        return;
      }
    }
    closeFailedNativeResource(cont, new Error(`Watched directory was replaced: ${nativePath}`));
  } finally {
    if (cont.selfRemoval.kind === 'checking') {
      cont.selfRemoval =
        cont.state === 'ACTIVE' ? { kind: 'idle', identity, sameNamedChild } : { kind: 'disabled' };
    }
  }
}

function createNativeContainer(
  path: string,
  nativePath: string,
  resourceKey: BackendResourceKey,
  options: Partial<FSWInstanceOptions>,
  subscriber: NativeSubscriber
): FsWatchContainer | undefined {
  let cont: FsWatchContainer;
  const selfRemoval = createLinuxSelfRemovalState(nativePath);
  const watcher = createFsWatchInstance(
    nativePath,
    options,
    (rawEvent, relativePath) => {
      const projectedPath = projectNativeRelativePath(nativePath, relativePath);
      publishNativeTrigger(cont, rawEvent, projectedPath, true, relativePath);
      if (isLinux && rawEvent === 'rename' && relativePath === sp.basename(nativePath)) {
        void retireIfSelfRemoved(cont, nativePath);
      }
    },
    subscriber.errHandler
  );
  if (!watcher) return;
  cont = {
    ...createSharedResourceState<NativeSubscriber>(resourceKey, [subscriber]),
    watcher,
    sequence: 0,
    selfRemoval,
  };
  FsWatchInstances.set(resourceKey, cont);
  watcher.on(EV.ERROR, (error: Error & { code: string }) => {
    void handleNativeError(path, cont, error);
  });
  return cont;
}

/**
 * Instantiates the fs_watch interface or binds listeners
 * to an existing one covering the same file system entry
 * @param path
 * @param fullPath absolute path
 * @param options to be passed to fs_watch
 * @param handlers container for event listener functions
 */
export function setFsWatchListener(
  path: string,
  fullPath: string,
  options: Partial<FSWInstanceOptions>,
  handlers: BackendHandlers,
  signal: AbortSignal
): BackendSubscription | undefined {
  const resourceKey = fullPath as BackendResourceKey;
  const subscriber: NativeSubscriber = {
    ...handlers,
    watchedPath: path,
    persistent: options.persistent ?? true,
  };
  let cont = FsWatchInstances.get(resourceKey);
  if (cont) {
    attachWatcherSubscriber(cont, subscriber);
  } else {
    cont = createNativeContainer(path, toNativeWatchPath(path), resourceKey, options, subscriber);
    if (!cont) return;
  }
  const subscription = createWatcherSubscription(cont, subscriber, FsWatchInstances);
  if (signal.aborted) {
    void subscription.close();
    return;
  }
  return subscription;
}

// Owned polling helpers

type PollSubscriber = {
  watchedPath: Path;
  interval: number;
  persistent: boolean;
  publish: BackendHandlers['publish'];
  errHandler: WatchHandlers['errHandler'];
  rawEmitter: WatchHandlers['rawEmitter'];
};

type PollingSubscriptionOptions = Pick<PollSubscriber, 'interval' | 'persistent'> & {
  followSymlinks: boolean;
};

type PollLoopState =
  | { phase: 'idle' }
  | { phase: 'scheduled'; timer: SchedulerTimer }
  | { phase: 'polling'; inFlight: Promise<void> }
  | { phase: 'draining'; inFlight: Promise<void> }
  | { phase: 'stopped' };

type PollBaseline = { kind: 'unprimed' } | { kind: 'observed'; observation: PollObservation };

type DirectoryRecheckState = { kind: 'idle' } | { kind: 'armed'; dueAt: number };

type PollResource = SharedResourceState<PollSubscriber> & {
  followSymlinks: boolean;
  scheduler: Scheduler;
  interval: number;
  persistent: boolean;
  baseline: PollBaseline;
  loop: PollLoopState;
  recheck: DirectoryRecheckState;
  sequence: number;
};

const MISSING_POLL_OBSERVATION: MissingPollObservation = Object.freeze({ missing: true });
const PollingInstances = new Map<BackendResourceKey, Map<Scheduler, PollResource>>();
// A link and its target have independent identities, metadata and change histories.
const LinkPollingInstances = new Map<BackendResourceKey, Map<Scheduler, PollResource>>();

export function isMissingObservation(
  observation: PollObservation
): observation is MissingPollObservation {
  return 'missing' in observation;
}

function observationsDiffer(previous: PollObservation, current: PollObservation): boolean {
  const previousMissing = isMissingObservation(previous);
  const currentMissing = isMissingObservation(current);
  if (previousMissing || currentMissing) return previousMissing !== currentMissing;

  const prev = statIdentity(previous);
  const curr = statIdentity(current);
  const reliableInodeChanged =
    !isWindows && prev.ino !== 0 && curr.ino !== 0 && prev.ino !== curr.ino;
  return (
    prev.size !== curr.size ||
    prev.mtimeMs !== curr.mtimeMs ||
    prev.mode !== curr.mode ||
    reliableInodeChanged
  );
}

function setTimerPersistence(timer: SchedulerTimer, persistent: boolean): void {
  if (persistent) timer.ref();
  else timer.unref();
}

function schedulePoll(resource: PollResource, delay = resource.interval): void {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  if (resource.loop.phase !== 'idle') return;
  const timer = resource.scheduler.setTimeout(() => {
    if (resource.state !== 'ACTIVE' || resource.loop.phase !== 'scheduled') return;
    let inFlight!: Promise<void>;
    inFlight = pollResource(resource);
    resource.loop = { phase: 'polling', inFlight };
  }, delay);
  resource.loop = { phase: 'scheduled', timer };
  setTimerPersistence(timer, resource.persistent);
}

async function pollResource(resource: PollResource): Promise<void> {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  const startedAt = resource.scheduler.now();
  let current: PollObservation | undefined;
  try {
    current = await (resource.followSymlinks ? stat : lstat)(resource.resource);
  } catch (error) {
    if (isMissingError(error)) {
      current = MISSING_POLL_OBSERVATION;
    } else if (resource.state === 'ACTIVE') {
      resource.subscribers.forEach((subscriber) => subscriber.errHandler(error));
    }
  }

  if (resource.state === 'ACTIVE' && current) {
    const previous =
      resource.baseline.kind === 'observed' ? resource.baseline.observation : undefined;
    resource.baseline = { kind: 'observed', observation: current };
    const now = resource.scheduler.now();
    const changed = previous !== undefined && observationsDiffer(previous, current);
    const directoryReplayDue = resource.recheck.kind === 'armed' && now >= resource.recheck.dueAt;
    if (!isMissingObservation(current) && current.isDirectory()) {
      if (changed) resource.recheck = { kind: 'armed', dueAt: now + POLL_DIRECTORY_RECHECK_DELAY };
      else if (directoryReplayDue) resource.recheck = { kind: 'idle' };
    } else {
      resource.recheck = { kind: 'idle' };
    }
    if (previous && (changed || directoryReplayDue)) {
      const trigger: PollTrigger = {
        kind: 'poll',
        resource: resource.resource,
        current,
        previous,
        sequence: ++resource.sequence,
        observedAt: resource.scheduler.now(),
      };
      resource.subscribers.forEach((subscriber) => {
        subscriber.rawEmitter(EV.CHANGE, resource.resource, { current, previous });
        subscriber.publish(trigger);
      });
    }
  }

  if (resource.state === 'ACTIVE' && resource.subscribers.size > 0) {
    resource.loop = { phase: 'idle' };
    const elapsed = resource.scheduler.now() - startedAt;
    schedulePoll(resource, Math.max(0, resource.interval - elapsed));
  } else if (resource.loop.phase === 'polling') {
    resource.loop = { phase: 'stopped' };
  }
}

function reconfigurePollResource(resource: PollResource): void {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  const interval = Math.min(...[...resource.subscribers].map((subscriber) => subscriber.interval));
  const persistent = [...resource.subscribers].some((subscriber) => subscriber.persistent);
  const intervalChanged = resource.interval !== interval;
  resource.interval = interval;
  resource.persistent = persistent;

  if (resource.loop.phase === 'scheduled') {
    if (intervalChanged) {
      resource.scheduler.clearTimeout(resource.loop.timer);
      resource.loop = { phase: 'idle' };
      schedulePoll(resource);
    } else {
      setTimerPersistence(resource.loop.timer, resource.persistent);
    }
  } else if (resource.loop.phase === 'idle') {
    schedulePoll(resource);
  }
}

/**
 * Adds a subscriber to a Chokidar-owned polling resource.
 */
export function setPollingListener(
  path: Path,
  fullPath: Path,
  options: PollingSubscriptionOptions,
  scheduler: Scheduler,
  handlers: BackendHandlers,
  initialStats: Stats | undefined,
  signal: AbortSignal
): BackendSubscription | undefined {
  const resourceKey = fullPath as BackendResourceKey;
  const subscriber: PollSubscriber = { watchedPath: path, ...options, ...handlers };
  const instances = options.followSymlinks ? PollingInstances : LinkPollingInstances;
  let resources = instances.get(resourceKey);
  if (!resources) {
    resources = new Map();
    instances.set(resourceKey, resources);
  }
  let resource = resources.get(scheduler);
  if (!resource || resource.state !== 'ACTIVE') {
    resource = {
      ...createSharedResourceState<PollSubscriber>(resourceKey),
      scheduler,
      followSymlinks: options.followSymlinks,
      interval: options.interval,
      persistent: options.persistent,
      baseline: initialStats
        ? { kind: 'observed', observation: initialStats }
        : { kind: 'unprimed' },
      loop: { phase: 'idle' },
      recheck: { kind: 'idle' },
      sequence: 0,
    };
    resources.set(scheduler, resource);
  } else if (resource.baseline.kind === 'unprimed' && initialStats) {
    resource.baseline = { kind: 'observed', observation: initialStats };
  }
  attachSharedSubscriber(resource, subscriber);
  reconfigurePollResource(resource);

  let closePromise: Promise<void> | undefined;
  const subscription: BackendSubscription = {
    resource: resourceKey,
    close: () => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        const remaining = detachSharedSubscriber(resource, subscriber);
        if (remaining === 'remaining') {
          reconfigurePollResource(resource);
          return;
        }
        if (remaining !== 'last') return;
        const currentResources = instances.get(resourceKey);
        if (currentResources?.get(scheduler) === resource) {
          currentResources.delete(scheduler);
          if (currentResources.size === 0) instances.delete(resourceKey);
        }
        if (resource.loop.phase === 'scheduled') {
          resource.scheduler.clearTimeout(resource.loop.timer);
          resource.loop = { phase: 'stopped' };
          invalidateSharedResource(resource);
          return;
        }
        if (resource.loop.phase === 'polling') {
          const inFlight = resource.loop.inFlight;
          retireSharedResource(resource);
          resource.loop = { phase: 'draining', inFlight };
          await Promise.allSettled([inFlight]);
        }
        resource.loop = { phase: 'stopped' };
        invalidateSharedResource(resource);
      })();
      return closePromise;
    },
  };
  if (signal.aborted) {
    void subscription.close();
    return;
  }
  return subscription;
}

/**
 * @mixin
 */

export function setRecursiveWatchFactoryForTests(factory?: RecursiveWatchFactory): void {
  if (RecursiveWatchInstances.size > 0) {
    throw new Error('Cannot replace the recursive watch factory while resources are active');
  }
  recursiveWatchFactory = factory ?? systemRecursiveWatchFactory;
  recursiveWatchUnsupported = false;
}

export function setNativeWatchFactoryForTests(factory?: NativeWatchFactory): void {
  if (FsWatchInstances.size > 0) {
    throw new Error('Cannot replace the native watch factory while resources are active');
  }
  nativeWatchFactory = factory ?? systemNativeWatchFactory;
}

export function failRecursiveWatch(path: string, error: unknown): boolean {
  const resource = RecursiveWatchInstances.get(sp.resolve(path) as BackendResourceKey);
  if (!resource) return false;
  failRecursiveResource(resource, error);
  return true;
}

export async function failNativeWatch(
  path: string,
  error: Error & { code: string }
): Promise<boolean> {
  const resource = FsWatchInstances.get(sp.resolve(path) as BackendResourceKey);
  if (!resource) return false;
  await handleNativeError(path, resource, error);
  return true;
}

export function nativeResourceCountForTests(): number {
  return FsWatchInstances.size;
}
