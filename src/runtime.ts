import { type BigIntStats, Stats, type WatchEventType } from 'node:fs';
import { type as osType } from 'node:os';
import * as sp from 'node:path';
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';
import type { EntryInfo } from 'readdirp';

const platform = process.platform;
export const isWindows: boolean = platform === 'win32';
export const isMacos: boolean = platform === 'darwin';
export const isLinux: boolean = platform === 'linux';
export const isFreeBSD: boolean = platform === 'freebsd';
export const isIBMi: boolean = osType() === 'OS400';

export type ErrorClass = 'missing' | 'permission' | 'recursive-unsupported' | 'other';
export const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

export function classifyError(error: unknown): ErrorClass {
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EPERM' || code === 'EACCES') return 'permission';
  return code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' ? 'recursive-unsupported' : 'other';
}

export const isMissingError = (error: unknown): boolean => classifyError(error) === 'missing';
export const isPermissionError = (error: unknown): boolean => classifyError(error) === 'permission';
export const isRecursiveWatchUnsupported = (error: unknown): boolean =>
  classifyError(error) === 'recursive-unsupported';

export interface SchedulerTimer {
  ref(): SchedulerTimer;
  unref(): SchedulerTimer;
}

export interface Scheduler {
  now(): number;
  setTimeout(callback: () => void, delay: number): SchedulerTimer;
  clearTimeout(timer: SchedulerTimer | undefined): void;
}

export const systemScheduler: Scheduler = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback: () => void, delay: number) => nodeSetTimeout(callback, delay),
  clearTimeout: (timer: SchedulerTimer | undefined) => {
    if (timer) nodeClearTimeout(timer as NodeJS.Timeout);
  },
});

export type Path = string;
export type LogicalPathKey = string & { readonly __logicalPathKey: unique symbol };
export type BackendResourceKey = string & { readonly __backendResourceKey: unique symbol };

export const EVENTS = {
  ALL: 'all',
  READY: 'ready',
  ADD: 'add',
  CHANGE: 'change',
  ADD_DIR: 'addDir',
  UNLINK: 'unlink',
  UNLINK_DIR: 'unlinkDir',
  RAW: 'raw',
  ERROR: 'error',
} as const;
export type EventName = (typeof EVENTS)[keyof typeof EVENTS];

export type NativeTrigger = {
  kind: 'native';
  resource: BackendResourceKey;
  rawEvent: WatchEventType;
  relativePath: string | null;
  sequence: number;
  observedAt: number;
};
export type MissingPollObservation = { missing: true };
export type PollObservation = Stats | MissingPollObservation;
export type PollTrigger = {
  kind: 'poll';
  resource: BackendResourceKey;
  current: PollObservation;
  previous?: PollObservation;
  sequence: number;
  observedAt: number;
};
export type BackendTrigger = NativeTrigger | PollTrigger;
export interface BackendSubscription {
  readonly resource: BackendResourceKey;
  close(): void | Promise<void>;
}
export interface WatchHandlers {
  errHandler: (err: unknown) => void;
  rawEmitter: (ev: WatchEventType, path: string | null, opts: unknown) => void;
}

export type AWF = { stabilityThreshold: number; pollInterval: number };
export type WatchBackend = 'auto' | 'native' | 'native-recursive' | 'polling';
export type BackendStrategy = 'polling' | 'native-per-directory' | 'native-recursive-preferred';
export type MatcherObject = { path: string; recursive?: boolean };
export type MatchFunction = (val: string, stats?: Stats) => boolean;
export type Matcher = string | RegExp | MatchFunction | MatcherObject;
type BasicOptions = {
  persistent: boolean;
  ignoreInitial: boolean;
  followSymlinks: boolean;
  cwd?: string;
  backend: WatchBackend;
  /** @deprecated Use `backend: 'polling'` instead. */
  usePolling: boolean;
  pollingInterval: number;
  pollingBinaryInterval: number;
  /** @deprecated Use `pollingInterval` instead. */
  interval: number;
  /** @deprecated Use `pollingBinaryInterval` instead. */
  binaryInterval: number;
  alwaysStat?: boolean;
  depth?: number;
  ignorePermissionErrors: boolean;
  atomic: boolean | number;
};
export type ChokidarOptions = Partial<
  BasicOptions & { ignored: Matcher | Matcher[]; awaitWriteFinish: boolean | Partial<AWF> }
>;
export type FSWInstanceOptions = BasicOptions & {
  ignored: readonly Matcher[];
  awaitWriteFinish: false | AWF;
  backendStrategy: BackendStrategy;
  backendCapabilities: import('./backend.js').BackendCapabilities;
};
export type ThrottleType = 'readdir' | 'watch' | 'add' | 'remove' | 'change';
export type Throttler = {
  timeoutObject: SchedulerTimer;
  clear: (invokeRelease?: boolean) => number;
  count: number;
};
export type EmitArgs = [path: Path, stats?: Stats];
export type EmitErrorArgs = [error: Error, stats?: Stats];
export type EmitArgsWithName = [event: EventName, ...EmitArgs];

const BACK_SLASH_RE = /\\/g;
const DOUBLE_SLASH_RE = /\/\//g;
const FLATTEN_STRING_RE = /(?!)/;

function hasDotSegment(path: string): boolean {
  let index = path.indexOf('/.');
  while (index !== -1) {
    const next = path.charCodeAt(index + 2);
    if (Number.isNaN(next) || next === 47) return true;
    if (next === 46) {
      const after = path.charCodeAt(index + 3);
      if (Number.isNaN(after) || after === 47) return true;
    }
    index = path.indexOf('/.', index + 2);
  }
  return false;
}

export function isCleanPosixPath(path: Path): boolean {
  return (
    path.charCodeAt(0) === 47 &&
    !path.includes('\\') &&
    !path.includes('//') &&
    !hasDotSegment(path)
  );
}

export function normalizePath(path: Path): Path {
  if (typeof path !== 'string') throw new TypeError('string expected');
  if (isCleanPosixPath(path)) return path;
  const unix = path.replace(BACK_SLASH_RE, '/');
  const unc = unix.startsWith('//');
  let normalized = sp.normalize(unix).replace(BACK_SLASH_RE, '/').replace(DOUBLE_SLASH_RE, '/');
  if (unc && !normalized.startsWith('//')) normalized = `/${normalized}`;
  return normalized === './' ? '.' : normalized;
}

export type StatIdentity = { size: number; mtimeMs: number; ino: number; mode: number };
const nsToMs = (ns: bigint): number =>
  Number(ns / 1_000_000_000n) * 1e3 + Number(ns % 1_000_000_000n) / 1e6;

export function statIdentity(stats: Stats): StatIdentity {
  if (typeof stats.mtimeMs !== 'bigint') return stats;
  const big = stats as unknown as BigIntStats;
  return {
    size: Number(big.size),
    mtimeMs: nsToMs(big.mtimeNs),
    ino: Number(big.ino),
    mode: Number(big.mode),
  };
}

const STATS_NUMBER_FIELDS = [
  'dev',
  'mode',
  'nlink',
  'uid',
  'gid',
  'rdev',
  'blksize',
  'ino',
  'size',
  'blocks',
] as const;
const STATS_TIME_FIELDS = ['atime', 'mtime', 'ctime', 'birthtime'] as const;
const HAS_STATS_DATE_GETTERS =
  typeof Object.getOwnPropertyDescriptor(Stats.prototype, 'mtime')?.get === 'function';

export function numberStats(stats: Stats): Stats {
  if (typeof stats.mtimeMs !== 'bigint') return stats;
  const big = stats as unknown as BigIntStats;
  const result = Object.create(Stats.prototype) as Record<string, unknown>;
  for (const field of STATS_NUMBER_FIELDS) result[field] = Number(big[field]);
  const times = [
    nsToMs(big.atimeNs),
    nsToMs(big.mtimeNs),
    nsToMs(big.ctimeNs),
    nsToMs(big.birthtimeNs),
  ];
  for (let i = 0; i < STATS_TIME_FIELDS.length; i++) {
    result[`${STATS_TIME_FIELDS[i]}Ms`] = times[i];
  }
  if (!HAS_STATS_DATE_GETTERS) {
    for (let i = 0; i < STATS_TIME_FIELDS.length; i++) {
      result[STATS_TIME_FIELDS[i]] = new Date(Math.round(times[i]));
    }
  }
  return result as unknown as Stats;
}

export function logicalPathKey(path: Path): LogicalPathKey {
  if (!isWindows && isCleanPosixPath(path) && (path.length === 1 || !path.endsWith('/'))) {
    // Flatten V8 ConsString trees from path.join/resolve before retaining as Map keys.
    return path.replace(FLATTEN_STRING_RE, '') as LogicalPathKey;
  }
  const resolved = sp.resolve(path);
  return (
    isWindows ? resolved.replace(BACK_SLASH_RE, '/') : resolved.replace(FLATTEN_STRING_RE, '')
  ) as LogicalPathKey;
}

const isInsideRelativePath = (relative: string): boolean =>
  relative !== '..' && !relative.startsWith(`..${sp.sep}`) && !sp.isAbsolute(relative);

export function isSameOrInside(root: Path, candidate: Path): boolean {
  const relative = sp.relative(root, candidate);
  return relative === '' || isInsideRelativePath(relative);
}

export function isStrictlyInside(root: Path, candidate: Path): boolean {
  const relative = sp.relative(root, candidate);
  return relative !== '' && isInsideRelativePath(relative);
}

export function isMatcherObject(matcher: Matcher): matcher is MatcherObject {
  return typeof matcher === 'object' && matcher !== null && !(matcher instanceof RegExp);
}

export function cloneOwnedMatcher(matcher: Matcher): Matcher {
  if (matcher instanceof RegExp) return new RegExp(matcher.source, matcher.flags);
  return isMatcherObject(matcher) ? Object.freeze({ ...matcher }) : matcher;
}

function compileMatcher(matcher: Matcher): MatchFunction {
  if (typeof matcher === 'function') return matcher;
  if (typeof matcher === 'string') return (candidate) => matcher === candidate;
  if (matcher instanceof RegExp) {
    return (candidate) => {
      matcher.lastIndex = 0;
      return matcher.test(candidate);
    };
  }
  if (isMatcherObject(matcher)) {
    if (!matcher.recursive) return (candidate) => matcher.path === candidate;
    const root =
      sp.dirname(matcher.path) === matcher.path ? matcher.path : matcher.path.replace(/\/+$/, '');
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return (candidate) => candidate === root || candidate.startsWith(prefix);
  }
  return () => false;
}

export function compileMatchers(matchers: readonly Matcher[]): MatchFunction {
  const patterns = matchers.map(compileMatcher);
  if (patterns.length === 0) return () => false;
  return (candidate: string, stats?: Stats): boolean => {
    const normalized = isWindows ? normalizePath(candidate) : sp.normalize(candidate);
    for (let i = 0; i < patterns.length; i++) if (patterns[i](normalized, stats)) return true;
    return false;
  };
}

export function normalizeMatcher(matcher: Matcher, cwd: string = process.cwd()): Matcher {
  if (typeof matcher === 'string') return sp.resolve(cwd, matcher);
  if (isMatcherObject(matcher))
    return { path: sp.resolve(cwd, matcher.path), recursive: matcher.recursive };
  return matcher;
}

const REPLACER_RE = isWindows ? /^\.[/\\]/ : /^\.\//;
export type WatchHelperContext = {
  capturePathGeneration: () => number;
  isntIgnored: (path: Path, stats?: EntryInfo['stats']) => boolean;
};

export class WatchHelper {
  watchPath: string;
  followSymlinks: boolean;
  recursiveRoot?: string;
  linkParent?: boolean;
  recursiveDisabled?: boolean;
  symlinkDepth = 0;
  observationTrigger?: NativeTrigger;
  realpathAncestry: Set<string> = new Set();
  pathGeneration: number;
  private readonly context: WatchHelperContext;

  constructor(path: string, follow: boolean, context: WatchHelperContext) {
    this.context = context;
    this.watchPath = path.replace(REPLACER_RE, '');
    this.followSymlinks = follow;
    this.pathGeneration = context.capturePathGeneration();
  }

  fork(path: string): WatchHelper {
    const helper = new WatchHelper(path, this.followSymlinks, this.context);
    helper.recursiveRoot = this.recursiveRoot;
    helper.recursiveDisabled = this.recursiveDisabled;
    helper.symlinkDepth = this.symlinkDepth;
    helper.observationTrigger = this.observationTrigger;
    helper.realpathAncestry = new Set(this.realpathAncestry);
    helper.pathGeneration = this.pathGeneration;
    return helper;
  }

  withObservation(trigger: NativeTrigger): WatchHelper {
    const helper = Object.create(this) as WatchHelper;
    helper.observationTrigger = trigger;
    return helper;
  }

  filterEntry(entry: EntryInfo): boolean {
    const stats = entry.stats ? (entry.stats = numberStats(entry.stats)) : undefined;
    return this.context.isntIgnored(sp.join(this.watchPath, entry.path), stats);
  }
}
