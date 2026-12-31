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
  type SchedulerTimer,
  statIdentity,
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
export const allocateSharedResourceGeneration = (): number => ++nextGeneration;

export function createSharedResourceState<Subscriber>(
  resource: BackendResourceKey,
  subscribers: Iterable<Subscriber> = []
): SharedResourceState<Subscriber> {
  return {
    resource,
    generation: ++nextGeneration,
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

export function retireSharedResource<Subscriber, Resource extends SharedResourceState<Subscriber>>(
  resource: Resource,
  registry?: Map<BackendResourceKey, Resource>
): boolean {
  if (resource.state !== 'ACTIVE') return false;
  resource.state = 'RETIRING';
  if (registry?.get(resource.resource) === resource) registry.delete(resource.resource);
  return true;
}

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
type SharedWatcherResource<S extends PersistentSubscriber> = SharedResourceState<S> & {
  watcher: NativeFsWatcher;
};

function reconfigureWatcherPersistence<S extends PersistentSubscriber>(
  resource: SharedWatcherResource<S>
): void {
  if ([...resource.subscribers].some((s) => s.persistent)) resource.watcher.ref();
  else resource.watcher.unref();
}

function invalidateWatcherResource<S extends PersistentSubscriber>(
  resource: SharedWatcherResource<S>,
  registry: Map<BackendResourceKey, SharedWatcherResource<S>>
): readonly S[] | undefined {
  const subscribers = invalidateSharedResource(resource);
  if (!subscribers) return;
  if (registry.get(resource.resource) === resource) registry.delete(resource.resource);
  resource.watcher.close();
  return subscribers;
}

function bindWatcherSubscription<
  S extends PersistentSubscriber,
  R extends SharedWatcherResource<S>,
>(
  resource: R,
  subscriber: S,
  registry: Map<BackendResourceKey, R>,
  signal: AbortSignal
): BackendSubscription | undefined {
  attachSharedSubscriber(resource, subscriber);
  reconfigureWatcherPersistence(resource);
  let closed = false;
  const subscription: BackendSubscription = {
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
  if (signal.aborted) {
    void subscription.close();
    return;
  }
  return subscription;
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
  failure?: (error: unknown) => void;
};

const EV = EVENTS;
const POLL_DIRECTORY_RECHECK_DELAY = 1000;
const LINUX_BIRTHTIME_AMBIGUITY_MS = 50;

export const backendNow = (): number => performance.now();

function toNativeWatchPath(path: string): string {
  const nativePath = sp.normalize(path);
  if (!isWindows) return nativePath;
  try {
    return realpathSync.native(nativePath);
  } catch {
    return nativePath;
  }
}

function projectNativeRelativePath(nativeRoot: string, relativePath: string | null): string | null {
  if (!isWindows || relativePath === null || !sp.isAbsolute(relativePath)) return relativePath;
  const root = sp.normalize(sp.toNamespacedPath(nativeRoot));
  const candidate = sp.normalize(sp.toNamespacedPath(relativePath));
  return isSameOrInside(root, candidate) ? sp.relative(root, candidate) || null : relativePath;
}

// Native fs.watch resources (shared per process)

type NativeSubscriber = BackendHandlers & { watchedPath: string; persistent: boolean };
type NativeDirIdentity = { dev: bigint; ino: bigint; birthtimeNs: bigint };
export type FsWatchContainer = SharedResourceState<NativeSubscriber> & {
  watcher: NativeFsWatcher;
  sequence: number;
  selfIdentity?: NativeDirIdentity;
  sameNamedChild: boolean;
  checkingSelfRemoval: boolean;
};

const FsWatchInstances = new Map<BackendResourceKey, FsWatchContainer>();

export type NativeWatchFactory = (
  path: string,
  options: { persistent: boolean | undefined },
  listener: WatchListener<string>
) => NativeFsWatcher;
let nativeWatchFactory: NativeWatchFactory = fsWatch;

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
let recursiveWatchFactory: RecursiveWatchFactory = fsWatch;

function failRecursiveResource(resource: RecursiveNativeResource, error: unknown): void {
  invalidateWatcherResource(resource, RecursiveWatchInstances)?.forEach((s) => s.failure(error));
}

export function subscribeRecursiveNative(
  path: string,
  persistent: boolean,
  handlers: Omit<RecursiveNativeSubscriber, 'watchedPath' | 'persistent'>,
  signal: AbortSignal
): RecursiveSubscriptionResult {
  if (recursiveWatchUnsupported) return { kind: 'unsupported' };
  const resourceKey = sp.resolve(path) as BackendResourceKey;
  const subscriber: RecursiveNativeSubscriber = { ...handlers, watchedPath: path, persistent };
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
          if (!created || created.state !== 'ACTIVE') return;
          if (RecursiveWatchInstances.get(resourceKey) !== created) return;
          const trigger: NativeTrigger = {
            kind: 'native',
            resource: resourceKey,
            rawEvent,
            relativePath: projectNativeRelativePath(nativePath, relativePath),
            sequence: ++created.sequence,
            observedAt: backendNow(),
          };
          created.subscribers.forEach((current) => {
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
    created = resource = { ...createSharedResourceState(resourceKey), watcher, sequence: 0 };
    RecursiveWatchInstances.set(resourceKey, resource);
    watcher.on(EV.ERROR, (error) => failRecursiveResource(resource!, error));
  }
  const subscription = bindWatcherSubscription(
    resource,
    subscriber,
    RecursiveWatchInstances,
    signal
  );
  return {
    kind: 'subscribed',
    subscription: subscription ?? { resource: resourceKey, close: () => {} },
  };
}

function publishNativeTrigger(
  cont: FsWatchContainer,
  rawEvent: WatchEventType,
  relativePath: string | null,
  emitRaw: boolean,
  rawRelativePath = relativePath,
  allowRetiring = false
): void {
  if (cont.state === 'CLOSED') return;
  if (cont.state === 'RETIRING' ? !allowRetiring : FsWatchInstances.get(cont.resource) !== cont) {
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
  cont.subscribers.forEach((s) => {
    if (emitRaw) s.rawEmitter(rawEvent, rawRelativePath, { watchedPath: s.watchedPath });
    s.publish(trigger);
  });
}

function closeFailedNativeResource(cont: FsWatchContainer, error: unknown): void {
  invalidateWatcherResource(cont, FsWatchInstances)?.forEach((s) => s.failure?.(error));
}

async function handleNativeError(
  path: string,
  cont: FsWatchContainer,
  error: Error & { code: string }
): Promise<void> {
  if (!retireSharedResource(cont, FsWatchInstances)) return;
  const broadcastError = () => {
    if (cont.state !== 'CLOSED') cont.subscribers.forEach((s) => s.errHandler(error));
  };
  // Workaround for Windows ReadDirectoryChangesW reporting deleted dir as EPERM.
  if (isWindows && error.code === 'EPERM') {
    try {
      const fd = await open(path, 'r');
      await fd.close();
      broadcastError();
    } catch {
      publishNativeTrigger(cont, 'rename', null, false, null, true);
    }
  } else {
    broadcastError();
  }
  closeFailedNativeResource(cont, error);
}

function initLinuxSelfIdentity(nativePath: string): {
  selfIdentity?: NativeDirIdentity;
  sameNamedChild: boolean;
} {
  if (!isLinux) return { sameNamedChild: false };
  try {
    const info = statSync(nativePath, { bigint: true });
    if (!info.isDirectory()) return { sameNamedChild: false };
    let sameNamedChild = false;
    try {
      lstatSync(sp.join(nativePath, sp.basename(nativePath)));
      sameNamedChild = true;
    } catch {}
    return {
      selfIdentity: { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs },
      sameNamedChild,
    };
  } catch {
    return { sameNamedChild: false };
  }
}

// inotify reports watched dir deletion as `rename` of its own basename, leaving the handle dead.
async function retireIfSelfRemoved(cont: FsWatchContainer, nativePath: string): Promise<void> {
  const identity = cont.selfIdentity;
  if (!identity || cont.checkingSelfRemoval) return;
  cont.checkingSelfRemoval = true;
  try {
    try {
      await lstat(sp.join(nativePath, sp.basename(nativePath)));
      cont.sameNamedChild = true;
      return;
    } catch (error) {
      if (!isMissingError(error)) return;
    }
    let current: import('node:fs').BigIntStats;
    try {
      current = await stat(nativePath, { bigint: true });
      if (!current.isDirectory()) return;
    } catch {
      return;
    }
    if (cont.state !== 'ACTIVE' || FsWatchInstances.get(cont.resource) !== cont) return;
    const hasBirth = identity.birthtimeNs !== 0n && current.birthtimeNs !== 0n;
    const identityChanged =
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      (hasBirth && current.birthtimeNs !== identity.birthtimeNs);
    if (!identityChanged) {
      if (cont.sameNamedChild) {
        cont.sameNamedChild = false;
        return;
      }
      if (
        hasBirth &&
        Date.now() - Number(identity.birthtimeNs / 1_000_000n) >= LINUX_BIRTHTIME_AMBIGUITY_MS
      ) {
        return;
      }
    }
    closeFailedNativeResource(cont, new Error(`Watched directory was replaced: ${nativePath}`));
  } finally {
    cont.checkingSelfRemoval = false;
    if (cont.state !== 'ACTIVE') cont.selfIdentity = undefined;
  }
}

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
  if (!cont) {
    const nativePath = toNativeWatchPath(path);
    const linuxState = initLinuxSelfIdentity(nativePath);
    let watcher: NativeFsWatcher;
    try {
      watcher = nativeWatchFactory(
        nativePath,
        { persistent: options.persistent },
        (rawEvent, relativePath) => {
          publishNativeTrigger(
            cont!,
            rawEvent,
            projectNativeRelativePath(nativePath, relativePath),
            true,
            relativePath
          );
          if (isLinux && rawEvent === 'rename' && relativePath === sp.basename(nativePath)) {
            void retireIfSelfRemoved(cont!, nativePath);
          }
        }
      );
    } catch (error) {
      subscriber.errHandler(error);
      return;
    }
    cont = {
      ...createSharedResourceState(resourceKey),
      watcher,
      sequence: 0,
      ...linuxState,
      checkingSelfRemoval: false,
    };
    FsWatchInstances.set(resourceKey, cont);
    watcher.on(EV.ERROR, (error: Error & { code: string }) => {
      void handleNativeError(path, cont!, error);
    });
  }
  return bindWatcherSubscription(cont, subscriber, FsWatchInstances, signal);
}

// Owned polling resources

type PollSubscriber = BackendHandlers & {
  watchedPath: Path;
  interval: number;
  persistent: boolean;
};
type PollingSubscriptionOptions = {
  interval: number;
  persistent: boolean;
  followSymlinks: boolean;
  initialDelay?: number;
};
type PollResource = SharedResourceState<PollSubscriber> & {
  followSymlinks: boolean;
  scheduler: Scheduler;
  interval: number;
  persistent: boolean;
  baseline?: PollObservation;
  timer?: SchedulerTimer;
  inFlight?: Promise<void>;
  recheckDueAt?: number;
  sequence: number;
};

const MISSING_POLL_OBSERVATION: MissingPollObservation = Object.freeze({ missing: true });
const PollingInstances = new Map<BackendResourceKey, Map<Scheduler, PollResource>>();
const LinkPollingInstances = new Map<BackendResourceKey, Map<Scheduler, PollResource>>();

export function isMissingObservation(obs: PollObservation): obs is MissingPollObservation {
  return 'missing' in obs;
}

function observationsDiffer(previous: PollObservation, current: PollObservation): boolean {
  const prevMissing = isMissingObservation(previous);
  const currMissing = isMissingObservation(current);
  if (prevMissing || currMissing) return prevMissing !== currMissing;
  const prev = statIdentity(previous);
  const curr = statIdentity(current);
  return (
    prev.size !== curr.size ||
    prev.mtimeMs !== curr.mtimeMs ||
    prev.mode !== curr.mode ||
    (!isWindows && prev.ino !== 0 && curr.ino !== 0 && prev.ino !== curr.ino)
  );
}

function setTimerPersistence(timer: SchedulerTimer, persistent: boolean): void {
  if (persistent) timer.ref();
  else timer.unref();
}

function schedulePoll(resource: PollResource, delay = resource.interval): void {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  if (resource.timer || resource.inFlight) return;
  resource.timer = resource.scheduler.setTimeout(() => {
    resource.timer = undefined;
    if (resource.state !== 'ACTIVE') return;
    resource.inFlight = pollResource(resource);
  }, delay);
  setTimerPersistence(resource.timer, resource.persistent);
}

async function pollResource(resource: PollResource): Promise<void> {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  const startedAt = resource.scheduler.now();
  let current: PollObservation | undefined;
  try {
    current = await (resource.followSymlinks ? stat : lstat)(resource.resource);
  } catch (error) {
    if (isMissingError(error)) current = MISSING_POLL_OBSERVATION;
    else if (resource.state === 'ACTIVE') resource.subscribers.forEach((s) => s.errHandler(error));
  }

  if (resource.state === 'ACTIVE' && current) {
    const previous = resource.baseline;
    resource.baseline = current;
    const now = resource.scheduler.now();
    const changed = previous !== undefined && observationsDiffer(previous, current);
    const recheckDue = resource.recheckDueAt !== undefined && now >= resource.recheckDueAt;
    if (!isMissingObservation(current) && current.isDirectory()) {
      if (changed) resource.recheckDueAt = now + POLL_DIRECTORY_RECHECK_DELAY;
      else if (recheckDue) resource.recheckDueAt = undefined;
    } else {
      resource.recheckDueAt = undefined;
    }
    if (previous && (changed || recheckDue)) {
      const trigger: PollTrigger = {
        kind: 'poll',
        resource: resource.resource,
        current,
        previous,
        sequence: ++resource.sequence,
        observedAt: resource.scheduler.now(),
      };
      resource.subscribers.forEach((s) => {
        s.rawEmitter(EV.CHANGE, resource.resource, { current, previous });
        s.publish(trigger);
      });
    }
  }

  resource.inFlight = undefined;
  if (resource.state === 'ACTIVE' && resource.subscribers.size > 0) {
    schedulePoll(resource, Math.max(0, resource.interval - (resource.scheduler.now() - startedAt)));
  }
}

function reconfigurePollResource(resource: PollResource, initialDelay?: number): void {
  if (resource.state !== 'ACTIVE' || resource.subscribers.size === 0) return;
  const interval = Math.min(...[...resource.subscribers].map((s) => s.interval));
  const persistent = [...resource.subscribers].some((s) => s.persistent);
  const intervalChanged = resource.interval !== interval;
  resource.interval = interval;
  resource.persistent = persistent;
  if (resource.timer) {
    if (intervalChanged) {
      resource.scheduler.clearTimeout(resource.timer);
      resource.timer = undefined;
      schedulePoll(resource);
    } else {
      setTimerPersistence(resource.timer, persistent);
    }
  } else if (!resource.inFlight) {
    schedulePoll(
      resource,
      initialDelay !== undefined ? Math.min(interval, initialDelay) : interval
    );
  }
}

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
  if (!resources) instances.set(resourceKey, (resources = new Map()));
  let resource = resources.get(scheduler);
  if (!resource || resource.state !== 'ACTIVE') {
    resource = {
      ...createSharedResourceState<PollSubscriber>(resourceKey),
      scheduler,
      followSymlinks: options.followSymlinks,
      interval: options.interval,
      persistent: options.persistent,
      baseline: initialStats,
      sequence: 0,
    };
    resources.set(scheduler, resource);
  } else if (!resource.baseline && initialStats) {
    resource.baseline = initialStats;
  }
  attachSharedSubscriber(resource, subscriber);
  reconfigurePollResource(resource, options.initialDelay);

  let closePromise: Promise<void> | undefined;
  const subscription: BackendSubscription = {
    resource: resourceKey,
    close: () =>
      (closePromise ??= (async () => {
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
        if (resource.timer) {
          resource.scheduler.clearTimeout(resource.timer);
          resource.timer = undefined;
        }
        if (resource.inFlight) {
          const inFlight = resource.inFlight;
          retireSharedResource(resource);
          await Promise.allSettled([inFlight]);
        }
        invalidateSharedResource(resource);
      })()),
  };
  if (signal.aborted) {
    void subscription.close();
    return;
  }
  return subscription;
}

export function setRecursiveWatchFactoryForTests(factory?: RecursiveWatchFactory): void {
  if (RecursiveWatchInstances.size > 0) {
    throw new Error('Cannot replace the recursive watch factory while resources are active');
  }
  recursiveWatchFactory = factory ?? fsWatch;
  recursiveWatchUnsupported = false;
}

export function setNativeWatchFactoryForTests(factory?: NativeWatchFactory): void {
  if (FsWatchInstances.size > 0) {
    throw new Error('Cannot replace the native watch factory while resources are active');
  }
  nativeWatchFactory = factory ?? fsWatch;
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

export const nativeResourceCountForTests = (): number => FsWatchInstances.size;
