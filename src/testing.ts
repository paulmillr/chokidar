import type { Stats } from 'node:fs';
import type { ReaddirpStream } from 'readdirp';
import type { NativeWatchFactory, RecursiveWatchFactory } from './backend.js';
import {
  failNativeWatch,
  failRecursiveWatch,
  nativeResourceCountForTests,
  setNativeWatchFactoryForTests,
  setRecursiveWatchFactoryForTests,
} from './backend.js';
import type { FSWatcher } from './index.js';
import type { EventPolicy, PathEventState, PendingChangeEmission, PendingWrite } from './policy.js';
import type { ObservationEngine } from './reconcile.js';
import type {
  EventName,
  LogicalPathKey,
  NativeTrigger,
  Path,
  Scheduler,
  WatchHandlers,
  WatchHelper,
} from './runtime.js';
import { logicalPathKey } from './runtime.js';
import type {
  Closer,
  DirEntry,
  LifecycleScope,
  LifecycleState,
  ObservedPathFact,
  ReconciliationQueue,
  ScanStreamOptions,
  TreeState,
} from './tree.js';

export type WatcherInternals = {
  lifecycle: LifecycleScope;
  state: LifecycleState;
  generation: number;
  abortController: AbortController;
  tasks: Set<Promise<unknown>>;
  closers: Map<string, Closer[]>;
  tree: TreeState;
  watched: TreeState['watched'];
  observed: TreeState['observed'];
  recursiveRoots: TreeState['recursiveRoots'];
  symlinkPaths: TreeState['symlinkPaths'];
  reconciliation: ReconciliationQueue;
  pendingReconciliations: ReconciliationQueue['pending'];
  events: EventPolicy;
  eventStates: EventPolicy['states'];
  pendingWrites: Map<string, PendingWrite>;
  pendingUnlinks: Map<string, Extract<PathEventState, { kind: 'pending-unlink' }>>;
  pendingChangeEmissions: Map<string, PendingChangeEmission>;
  handler: ObservationEngine;
  scheduler: Scheduler;
  streams: Set<ReaddirpStream>;
  readyEmitted: boolean;
  emitRaw: WatchHandlers['rawEmitter'];
  drainTasks(): Promise<void>;
  createHelper(path: Path): WatchHelper;
  emitEvent(event: EventName, path: Path, stats?: Stats): Promise<void>;
  logicalKey(path: Path): LogicalPathKey;
  isIgnored(path: Path, stats?: Stats): boolean;
  awaitWriteFinish(
    path: Path,
    threshold: number,
    event: EventName,
    emit: (err?: Error, stat?: Stats) => void,
    logicalKey?: LogicalPathKey
  ): void;
  addPathCloser(path: Path, closer: () => void | Promise<void>): void;
  removePath(directory: string, item: string, isDirectory?: boolean): void;
  createScanStream(root: Path, options?: ScanStreamOptions): ReaddirpStream | undefined;
  walkMissingRoot(path: string): Promise<number>;
  recordObserved(
    path: Path,
    stats: Stats,
    transition?: ObservedPathFact['transition'],
    trigger?: NativeTrigger,
    initialRecursive?: boolean
  ): void;
  directoryEntry(directory: string): DirEntry;
  trackTask(task: Promise<unknown>): Promise<unknown>;
  enqueueReconciliation(
    scope: Path,
    work: () => Promise<void>,
    coalescePath?: Path | false
  ): Promise<void>;
  isDuplicateObservation(path: Path, stats: Stats, trigger: NativeTrigger): boolean;
};

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
export const nativeReportsWatchedDirRemoval: boolean =
  nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 12);

export const backendTesting: {
  nativeResourceCount: () => number;
  setNativeWatchFactory: (factory?: NativeWatchFactory) => void;
  setRecursiveWatchFactory: (factory?: RecursiveWatchFactory) => void;
  failRecursiveWatch: (path: string, error: unknown) => boolean;
  failNativeWatch: (path: string, error: Error & { code: string }) => Promise<boolean>;
} = {
  nativeResourceCount: nativeResourceCountForTests,
  setNativeWatchFactory: setNativeWatchFactoryForTests,
  setRecursiveWatchFactory: setRecursiveWatchFactoryForTests,
  failRecursiveWatch,
  failNativeWatch,
};

function filterStates<K extends PathEventState['kind']>(
  states: Map<string, PathEventState>,
  kind: K
): Map<string, Extract<PathEventState, { kind: K }>> {
  const map = new Map<string, Extract<PathEventState, { kind: K }>>();
  for (const [key, state] of states) {
    if (state.kind === kind) map.set(key, state as Extract<PathEventState, { kind: K }>);
  }
  return map;
}

/** Deliberately unpackaged test seam for race injection and state assertions. */
export function inspectWatcher(watcher: FSWatcher): WatcherInternals {
  const { lifecycle, tree, reconciliation, events, handler, scheduler, streams } = watcher;
  return {
    lifecycle,
    state: lifecycle.state,
    generation: lifecycle.generation,
    abortController: lifecycle.abortController,
    tasks: lifecycle.tasks,
    closers: lifecycle.closers,
    tree,
    watched: tree.watched,
    observed: tree.observed,
    recursiveRoots: tree.recursiveRoots,
    symlinkPaths: tree.symlinkPaths,
    reconciliation,
    pendingReconciliations: reconciliation.pending,
    events,
    eventStates: events.states,
    get pendingWrites() {
      return filterStates(events.states, 'awaiting-write-finish');
    },
    get pendingUnlinks() {
      return filterStates(events.states, 'pending-unlink');
    },
    get pendingChangeEmissions() {
      return filterStates(events.states, 'change-window');
    },
    handler,
    scheduler,
    streams,
    emitRaw: (...args) => watcher.emitRaw(...args),
    get readyEmitted() {
      return watcher.readyEmitted;
    },
    set readyEmitted(value: boolean) {
      watcher.readyEmitted = value;
    },
    drainTasks: () => lifecycle.drain(),
    createHelper: (path) => watcher.createHelper(path),
    emitEvent: (event, path, stats) => watcher.emitEvent(event, path, stats),
    logicalKey: logicalPathKey,
    isIgnored: (path, stats) => watcher.isIgnored(path, stats),
    awaitWriteFinish: (path, threshold, event, emit, key) =>
      events.awaitWriteFinish(path, threshold, event, emit, key),
    addPathCloser: (path, closer) => watcher.addPathCloser(path, closer),
    removePath: (directory, item, isDirectory) => watcher.removePath(directory, item, isDirectory),
    createScanStream: (root, options) => watcher.createScanStream(root, options),
    walkMissingRoot: async (path: string) => {
      const original = handler.addPathOnce;
      let calls = 0;
      handler.addPathOnce = async () => {
        calls += 1;
        return 'watch-parent';
      };
      try {
        await handler.addRoot(path, true, watcher.capturePathGeneration());
        return calls;
      } finally {
        handler.addPathOnce = original;
      }
    },
    recordObserved: (path, stats, transition, trigger, initialRecursive) =>
      tree.recordObserved(path, stats, transition, trigger, initialRecursive),
    directoryEntry: (directory) => tree.getDirectory(directory),
    trackTask: (task) => lifecycle.track(task),
    enqueueReconciliation: (scope, work, coalescePath = scope) =>
      reconciliation.enqueue(scope, work, coalescePath),
    isDuplicateObservation: (path, stats, trigger) =>
      tree.isDuplicateObservation(path, stats, trigger),
  };
}
