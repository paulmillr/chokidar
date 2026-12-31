import type { Stats } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import * as sp from 'node:path';
import {
  EVENTS,
  isMissingError,
  isWindows,
  logicalPathKey,
  statIdentity,
  type EmitArgs,
  type EmitArgsWithName,
  type EmitErrorArgs,
  type EventName,
  type FSWInstanceOptions,
  type LogicalPathKey,
  type Path,
  type Scheduler,
  type SchedulerTimer,
} from './runtime.js';
import { LifecycleScope } from './tree.js';

export type PendingWrite = {
  lastChange: number;
  event: EventName;
  phase: 'scheduled' | 'stat-in-flight';
  timer?: SchedulerTimer;
  cancelWait: () => EventName;
};

export type PendingChangeEmission = {
  path: Path;
  stats?: Stats;
  replay: boolean;
  suppressedCount: number;
  windowTimer: SchedulerTimer;
  /** A held leading change that reported an empty file; `release` publishes it. */
  held?: { timer: SchedulerTimer; release: () => void };
};

export type PathEventState =
  | {
      kind: 'held-add';
      path: Path;
      stats?: Stats;
      timer?: SchedulerTimer;
      release: () => void;
    }
  | {
      kind: 'pending-unlink';
      event: EmitArgsWithName;
      timer: SchedulerTimer;
    }
  | ({ kind: 'awaiting-write-finish' } & PendingWrite)
  | ({ kind: 'change-window' } & PendingChangeEmission);

/**
 * `writeFile` creates or truncates before it writes, and a callback can stat the
 * file in between (always on Windows with Node 22/24). An `add` or leading
 * `change` that sees an empty file is held until the data arrives, at most this
 * long: one event, with the written stats.
 */
const EMPTY_FILE_HOLD = 10;
const CHANGE_BURST_WINDOW = 50;

type EventPolicyContext = {
  options: FSWInstanceOptions;
  scheduler: Scheduler;
  lifecycle: LifecycleScope;
  isClosed: () => boolean;
  capturePathGeneration: () => number;
  isPathGenerationActive: (path: Path, generation: number) => boolean;
  isReady: () => boolean;
  isIgnored: (path: Path, stats?: Stats) => boolean;
  remove: (directory: string, item: string) => void;
  handleError: (error: unknown) => void;
  publish: (event: EventName, args: EmitArgs | EmitErrorArgs) => void;
};

function isEmptyFile(stats: Stats | undefined): boolean {
  return stats !== undefined && stats.isFile() && statIdentity(stats).size === 0;
}

function sameChangeStats(left: Stats | undefined, right: Stats | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  const a = statIdentity(left);
  const b = statIdentity(right);
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.mode === b.mode;
}

/** Converts truthful tree transitions into the public, timing-aware event API. */
export class EventPolicy {
  readonly states: Map<string, PathEventState> = new Map();
  private readonly inFlightStats: Map<string, symbol> = new Map();
  private readonly context: EventPolicyContext;

  constructor(context: EventPolicyContext) {
    this.context = context;
  }

  private presentPath(path: Path): Path {
    if (isWindows) path = sp.normalize(path);
    return this.context.options.cwd ? sp.relative(this.context.options.cwd, path) : path;
  }

  private clearStateTimers(state: PathEventState): void {
    switch (state.kind) {
      case 'held-add':
      case 'pending-unlink':
      case 'awaiting-write-finish':
        this.context.scheduler.clearTimeout(state.timer);
        state.timer = undefined;
        break;
      case 'change-window':
        this.context.scheduler.clearTimeout(state.windowTimer);
        if (state.held) this.context.scheduler.clearTimeout(state.held.timer);
        state.held = undefined;
        break;
    }
  }

  private cancelState(logicalKey: string): void {
    const state = this.states.get(logicalKey);
    if (!state) return;
    this.states.delete(logicalKey);
    this.clearStateTimers(state);
  }

  private setTimeout(callback: () => void, delay: number): SchedulerTimer {
    const timer = this.context.scheduler.setTimeout(callback, delay);
    if (!this.context.options.persistent) timer.unref();
    return timer;
  }

  /**
   * Notifies the policy that `path` was removed from the tree. Cancels any
   * in-flight `alwaysStat` lookup and any `awaitWriteFinish` wait, returning
   * true when the corresponding `unlink` should be suppressed (the file vanished
   * before its initial `add` ever stabilized).
   */
  onPathRemoved(path: Path): boolean {
    const logicalKey = logicalPathKey(path);
    this.inFlightStats.delete(logicalKey);
    const state = this.states.get(logicalKey);
    if (this.context.options.awaitWriteFinish && state?.kind === 'awaiting-write-finish') {
      return state.cancelWait() === EVENTS.ADD;
    }
    return false;
  }

  async emit(event: EventName, path: Path, stats?: Stats): Promise<void> {
    if (this.context.isClosed()) return;

    const { options, scheduler } = this.context;
    const sourcePath = path;
    const logicalKey = logicalPathKey(path);
    const generation = this.context.lifecycle.generation;
    const pathGeneration = this.context.capturePathGeneration();
    path = this.presentPath(path);
    const args: EmitArgs | EmitErrorArgs = [path];
    if (stats != null) args.push(stats);

    let current = this.states.get(logicalKey);
    if (current?.kind === 'held-add') {
      if (event === EVENTS.CHANGE) {
        // The data of a held create landed: announce the file with it.
        current.path = sourcePath;
        if (stats) current.stats = stats;
        if (!isEmptyFile(stats)) current.release();
        return;
      }
      // Any other event for the path follows the add it held back.
      current.release();
      current = this.states.get(logicalKey);
    }

    const awf = options.awaitWriteFinish;
    if (current?.kind === 'awaiting-write-finish') {
      if (event === EVENTS.UNLINK || event === EVENTS.UNLINK_DIR) {
        const cancelledEvent = current.cancelWait();
        current = undefined;
        if (event === EVENTS.UNLINK && cancelledEvent === EVENTS.ADD) return;
      } else if (awf) {
        current.lastChange = scheduler.now();
        return;
      }
    }

    if (event === EVENTS.UNLINK || event === EVENTS.UNLINK_DIR) {
      this.inFlightStats.delete(logicalKey);
      if (current?.kind === 'change-window') {
        this.cancelState(logicalKey);
        current = undefined;
      }
    }

    if (options.atomic) {
      if (event === EVENTS.UNLINK) {
        this.cancelState(logicalKey);
        const entry: EmitArgsWithName = [event, ...args];
        const pending: Extract<PathEventState, { kind: 'pending-unlink' }> = {
          kind: 'pending-unlink',
          event: entry,
          timer: undefined as unknown as SchedulerTimer,
        };
        pending.timer = this.setTimeout(
          () => {
            if (this.states.get(logicalKey) !== pending) return;
            this.states.delete(logicalKey);
            if (this.context.isClosed()) return;
            const [pendingEvent, ...pendingArgs] = pending.event;
            this.context.publish(pendingEvent, pendingArgs);
          },
          typeof options.atomic === 'number' ? options.atomic : 100
        );
        this.states.set(logicalKey, pending);
        return;
      }
      if (current?.kind === 'pending-unlink') {
        if (event === EVENTS.ADD) {
          event = EVENTS.CHANGE;
          this.cancelState(logicalKey);
          current = undefined;
        } else if (event === EVENTS.ADD_DIR) {
          // A directory replaced the file: the unlink is final, and it must be
          // published before the `addDir` that follows it.
          const [pendingEvent, ...pendingArgs] = current.event;
          this.cancelState(logicalKey);
          current = undefined;
          this.context.publish(pendingEvent, pendingArgs);
          if (
            this.context.isClosed() ||
            !this.context.isPathGenerationActive(logicalKey, pathGeneration)
          ) {
            return;
          }
        }
      }
    }

    if (awf && (event === EVENTS.ADD || event === EVENTS.CHANGE) && this.context.isReady()) {
      const awfEmit = (error?: Error, currentStats?: Stats) => {
        if (this.context.isClosed()) return;
        if (error) {
          this.context.handleError(error);
        } else if (currentStats && !this.context.isIgnored(sourcePath, currentStats)) {
          if (args.length > 1) args[1] = currentStats;
          else args.push(currentStats);
          this.context.publish(event, args);
        }
      };
      this.awaitWriteFinish(path, awf.stabilityThreshold, event, awfEmit, logicalKey);
      return;
    }

    if (event === EVENTS.ADD && isEmptyFile(stats) && this.context.isReady()) {
      this.cancelState(logicalKey);
      const held: Extract<PathEventState, { kind: 'held-add' }> = {
        kind: 'held-add',
        path: sourcePath,
        stats,
        release: () => {
          this.context.scheduler.clearTimeout(held.timer);
          held.timer = undefined;
          if (this.states.get(logicalKey) !== held) return;
          this.states.delete(logicalKey);
          if (
            this.context.isClosed() ||
            !this.context.lifecycle.isActive(generation) ||
            !this.context.isPathGenerationActive(logicalKey, pathGeneration)
          ) {
            return;
          }
          const heldArgs: EmitArgs = [this.presentPath(held.path)];
          if (held.stats) heldArgs.push(held.stats);
          if (!this.context.isIgnored(held.path, held.stats))
            this.context.publish(EVENTS.ADD, heldArgs);
        },
      };
      held.timer = this.setTimeout(held.release, EMPTY_FILE_HOLD);
      this.states.set(logicalKey, held);
      return;
    }

    if (event === EVENTS.CHANGE) {
      if (current?.kind === 'change-window') {
        current.suppressedCount += 1;
        if (!sameChangeStats(current.stats, stats)) {
          current.path = sourcePath;
          current.stats = stats;
          current.replay = true;
          // The data of a held truncate-then-write landed: publish it now.
          if (current.held && !isEmptyFile(stats)) current.held.release();
        }
        return;
      }
      this.cancelState(logicalKey);
      const pending: Extract<PathEventState, { kind: 'change-window' }> = {
        kind: 'change-window',
        path: sourcePath,
        stats,
        replay: false,
        suppressedCount: 0,
        windowTimer: undefined as unknown as SchedulerTimer,
      };
      pending.windowTimer = this.setTimeout(() => {
        if (this.states.get(logicalKey) !== pending) return;
        this.states.delete(logicalKey);
        if (pending.held) this.context.scheduler.clearTimeout(pending.held.timer);
        pending.held = undefined;
        if (
          pending.suppressedCount > 0 &&
          pending.replay &&
          this.context.lifecycle.isActive(generation) &&
          this.context.isPathGenerationActive(logicalKey, pathGeneration) &&
          !this.context.isIgnored(pending.path, pending.stats)
        ) {
          void this.emit(EVENTS.CHANGE, pending.path, pending.stats);
        }
      }, CHANGE_BURST_WINDOW);
      this.states.set(logicalKey, pending);
      if (isEmptyFile(stats)) {
        // Publish the newest stats seen; later writes replay as usual.
        const release = (): void => {
          if (pending.held) this.context.scheduler.clearTimeout(pending.held.timer);
          pending.held = undefined;
          if (
            this.states.get(logicalKey) !== pending ||
            this.context.isClosed() ||
            !this.context.lifecycle.isActive(generation) ||
            !this.context.isPathGenerationActive(logicalKey, pathGeneration)
          ) {
            return;
          }
          pending.replay = false;
          const heldArgs: EmitArgs = [this.presentPath(pending.path)];
          if (pending.stats) heldArgs.push(pending.stats);
          if (!this.context.isIgnored(pending.path, pending.stats))
            this.context.publish(EVENTS.CHANGE, heldArgs);
        };
        pending.held = { timer: this.setTimeout(release, EMPTY_FILE_HOLD), release };
        return;
      }
    }

    if (
      options.alwaysStat &&
      stats === undefined &&
      (event === EVENTS.ADD || event === EVENTS.ADD_DIR || event === EVENTS.CHANGE)
    ) {
      const fullPath = options.cwd ? sp.join(options.cwd, path) : path;
      const statToken = Symbol(logicalKey);
      this.inFlightStats.set(logicalKey, statToken);
      try {
        stats = await (options.followSymlinks ? stat : lstat)(fullPath);
      } catch (error) {
        this.context.handleError(error);
      }
      const stillCurrent = this.inFlightStats.get(logicalKey) === statToken;
      if (stillCurrent) this.inFlightStats.delete(logicalKey);
      if (
        !stillCurrent ||
        !stats ||
        !this.context.lifecycle.isActive(generation) ||
        !this.context.isPathGenerationActive(logicalKey, pathGeneration) ||
        this.context.isIgnored(sourcePath, stats)
      ) {
        return;
      }
      args.push(stats);
    }
    this.context.publish(event, args);
  }

  awaitWriteFinish(
    path: Path,
    threshold: number,
    event: EventName,
    awfEmit: (error?: Error, stats?: Stats) => void,
    logicalKey?: LogicalPathKey
  ): void {
    const awf = this.context.options.awaitWriteFinish;
    if (typeof awf !== 'object') return;
    const pollInterval = awf.pollInterval;
    let fullPath = path;
    if (this.context.options.cwd && !sp.isAbsolute(path)) {
      fullPath = sp.join(this.context.options.cwd, path);
    }
    const writeKey = logicalKey ?? logicalPathKey(fullPath);
    const existing = this.states.get(writeKey);
    if (existing?.kind === 'awaiting-write-finish') return;
    if (existing) this.cancelState(writeKey);

    const generation = this.context.lifecycle.generation;
    const pending: Extract<PathEventState, { kind: 'awaiting-write-finish' }> = {
      kind: 'awaiting-write-finish',
      event,
      lastChange: this.context.scheduler.now(),
      phase: 'scheduled',
      cancelWait: () => {
        if (this.states.get(writeKey) === pending) this.states.delete(writeKey);
        this.context.scheduler.clearTimeout(pending.timer);
        pending.timer = undefined;
        return event;
      },
    };
    // A stat in flight when this wait is cancelled must not adopt a newer wait for the path.
    const isCurrent = () =>
      this.context.lifecycle.isActive(generation) && this.states.get(writeKey) === pending;

    const inspect = (previous?: Stats): void => {
      pending.phase = 'stat-in-flight';
      pending.timer = undefined;
      const task = (async () => {
        let current: Stats;
        try {
          current = await (this.context.options.followSymlinks ? stat : lstat)(fullPath);
        } catch (error) {
          if (!isCurrent()) return;
          if (isMissingError(error)) {
            this.context.remove(sp.dirname(fullPath), sp.basename(fullPath));
            // Never leave the path suppressed if the removal did not cancel this wait.
            if (this.states.get(writeKey) === pending) pending.cancelWait();
          } else {
            this.states.delete(writeKey);
            awfEmit(error as Error);
          }
          return;
        }

        if (!isCurrent()) return;
        const now = this.context.scheduler.now();
        if (previous && current.size !== previous.size) pending.lastChange = now;
        if (now - pending.lastChange >= threshold) {
          this.states.delete(writeKey);
          awfEmit(undefined, current);
        } else {
          pending.phase = 'scheduled';
          pending.timer = this.setTimeout(() => inspect(current), pollInterval);
        }
      })();
      this.context.lifecycle.track(task);
    };

    this.states.set(writeKey, pending);
    pending.timer = this.setTimeout(inspect, pollInterval);
  }

  cancelPath(path: Path): void {
    const logicalKey = logicalPathKey(path);
    this.inFlightStats.delete(logicalKey);
    this.cancelState(logicalKey);
  }

  cancelWhere(contains: (path: string) => boolean): void {
    for (const path of [...this.states.keys()]) {
      if (contains(path)) this.cancelState(path);
    }
    for (const path of [...this.inFlightStats.keys()]) {
      if (contains(path)) this.inFlightStats.delete(path);
    }
  }

  close(): void {
    this.inFlightStats.clear();
    for (const state of this.states.values()) {
      this.clearStateTimers(state);
    }
    this.states.clear();
  }
}
