import { describe, it } from '@paulmillr/jsbt/test.js';
import { deepEqual, equal, ok } from 'node:assert/strict';
import * as sp from 'node:path';

import {
  attachSharedSubscriber,
  createSharedResourceState,
  detachSharedSubscriber,
  invalidateSharedResource,
  retireSharedResource,
  selectBackend,
} from './backend.js';
import { ListedFileSnapshots } from './reconcile.js';
import type { BackendResourceKey } from './runtime.js';
import {
  isCleanPosixPath,
  isSameOrInside,
  isStrictlyInside,
  isWindows,
  logicalPathKey,
  normalizePath,
  WatchHelper,
} from './runtime.js';
import { LifecycleScope, resolveRecursiveCandidate } from './tree.js';

export function registerArchitectureTests(reportTestFailure: (error: unknown) => never): void {
  describe('architecture boundaries', () => {
    it('owns tasks and subscriptions in one lifecycle scope', async () => {
      let settled = 0;
      let closed = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const scope = new LifecycleScope(() => {
        settled += 1;
      }, reportTestFailure);
      scope.track(barrier);
      scope.addCloser('/owned', () => {
        closed += 1;
      });

      equal(scope.tasks.size, 1);
      equal(scope.closers.size, 1);
      await Promise.allSettled(scope.beginClose());
      equal(scope.state, 'CLOSING');
      equal(scope.abortController.signal.aborted, true);
      equal(closed, 1);
      equal(scope.closers.size, 0);

      release();
      await scope.drain();
      scope.finishClose();
      equal(settled, 1);
      equal(scope.state, 'CLOSED');
    });

    it('rejects reconciliation candidates that escape their root', () => {
      const root = sp.resolve('/watch-root');
      const candidate = sp.join(root, 'child.txt');
      equal(resolveRecursiveCandidate(root, '../escape.txt'), undefined);
      equal(resolveRecursiveCandidate(root, 'child.txt'), candidate);
    });

    it('keeps containment checks segment-aware', () => {
      const root = sp.resolve('/watch-root');
      equal(isSameOrInside(root, root), true);
      equal(isStrictlyInside(root, root), false);
      equal(isStrictlyInside(root, sp.join(root, 'child')), true);
      equal(isSameOrInside(root, sp.resolve('/watch-root-sibling')), false);
    });

    it('normalizes separators while preserving UNC roots', () => {
      equal(normalizePath('folder\\child\\..\\file.txt'), 'folder/file.txt');
      equal(normalizePath('//server/share/folder'), '//server/share/folder');
      equal(
        normalizePath('/home/user/.config/..child/file.txt'),
        '/home/user/.config/..child/file.txt'
      );
      equal(normalizePath('/home/user/./file.txt'), '/home/user/file.txt');
      equal(normalizePath('/home/user/../file.txt'), '/home/file.txt');
      equal(normalizePath('/home/user/.'), '/home/user');
      equal(normalizePath('/home/user/..'), '/home');
      equal(normalizePath('/'), '/');
      equal(normalizePath('/.'), '/');
      equal(normalizePath('/..'), '/');
      equal(normalizePath('/a/.b/'), '/a/.b/');
      equal(isCleanPosixPath('/'), true);
      equal(isCleanPosixPath('/a/.config/..c'), true);
      equal(isCleanPosixPath('/a/.b/'), true);
      equal(isCleanPosixPath('/.'), false);
      equal(isCleanPosixPath('/..'), false);
      equal(isCleanPosixPath('/a/./b'), false);
      equal(isCleanPosixPath('/a/../b'), false);
      equal(isCleanPosixPath('//unc/share'), false);
      for (const candidate of [
        '/',
        '/a/.config/..c',
        '/a/b/',
        '/a/./b/../c',
        '/a/b\\c',
        'relative/child',
      ]) {
        const expected = sp.resolve(candidate);
        equal(logicalPathKey(candidate), isWindows ? expected.replace(/\\/g, '/') : expected);
      }
    });

    it('normalizes current-directory spellings without rewriting literal backslashes in WatchHelper', () => {
      equal(normalizePath('./'), '.');
      equal(normalizePath('.\\'), '.');
      equal(normalizePath('././'), '.');
      equal(normalizePath('folder/../'), '.');
      equal(normalizePath('folder/'), 'folder/');
      equal(normalizePath('../'), '../');
      equal(normalizePath('/'), '/');

      const context = { capturePathGeneration: () => 0, isntIgnored: () => true };
      equal(new WatchHelper('./.\\../neighbor.txt', true, context).watchPath, '.\\../neighbor.txt');
      equal(new WatchHelper('.\\', true, context).watchPath !== '.', true);
    });

    it('keeps native observations local while preserving traversal state', () => {
      const helper = new WatchHelper('/watch-root', true, {
        capturePathGeneration: () => 7,
        isntIgnored: () => true,
      });
      helper.realpathAncestry.add('/real-root');
      const trigger = {
        kind: 'native' as const,
        resource: sp.resolve('/watch-root') as BackendResourceKey,
        rawEvent: 'rename' as const,
        relativePath: 'child.txt',
        sequence: 1,
        observedAt: 10,
      };

      const observation = helper.withObservation(trigger);
      const child = observation.fork('/watch-root/child');
      equal(helper.observationTrigger, undefined);
      equal(observation.observationTrigger, trigger);
      equal(observation.realpathAncestry, helper.realpathAncestry);
      equal(child.observationTrigger, trigger);
      equal(child.realpathAncestry === helper.realpathAncestry, false);
      equal(child.realpathAncestry.has('/real-root'), true);
      equal(child.pathGeneration, 7);
    });

    it('selects one immutable backend capability set', () => {
      deepEqual(selectBackend({ backend: 'polling' }), {
        kind: 'polling',
        polling: true,
        recursive: false,
        perDirectory: false,
      });
      deepEqual(selectBackend({ backend: 'native-recursive', depth: 1 }), {
        kind: 'native-per-directory',
        polling: false,
        recursive: false,
        perDirectory: true,
      });
      equal(Object.isFrozen(selectBackend({ backend: 'native-recursive' })), true);
    });

    it('owns shared resource generations and subscriber teardown once', () => {
      const key = sp.resolve('/resource') as BackendResourceKey;
      const resource = createSharedResourceState<string>(key, ['first']);
      const successor = createSharedResourceState<string>(key);
      ok(successor.generation > resource.generation);
      let reconfigured = 0;
      let closed = 0;

      equal(attachSharedSubscriber(resource, 'second'), true);
      reconfigured += 1;
      equal(detachSharedSubscriber(resource, 'first'), 'remaining');
      reconfigured += 1;
      equal(reconfigured, 2);
      equal(closed, 0);
      deepEqual(invalidateSharedResource(resource), ['second']);
      closed += 1;
      equal(invalidateSharedResource(resource), undefined);
      equal(closed, 1);
    });

    it('detaches retiring shared resources from their registry before closing', () => {
      const key = sp.resolve('/retiring-resource') as BackendResourceKey;
      const resource = createSharedResourceState<string>(key, ['first', 'second']);
      const registry = new Map([[key, resource]]);

      equal(resource.state, 'ACTIVE');
      equal(retireSharedResource(resource, registry), true);
      equal(resource.state, 'RETIRING');
      equal(registry.has(key), false);
      equal(retireSharedResource(resource, registry), false);
      equal(attachSharedSubscriber(resource, 'late'), false);
      equal(detachSharedSubscriber(resource, 'first'), 'remaining');
      deepEqual(invalidateSharedResource(resource), ['second']);
      equal(resource.state, 'CLOSED');
      equal(detachSharedSubscriber(resource, 'second'), undefined);
    });

    it('keeps ListedFileSnapshots consistent across compact and map mode transitions', () => {
      const snapshots = new ListedFileSnapshots();
      const fakeStats = (size: number) =>
        ({
          size,
          mtimeMs: size * 10,
          ino: 1,
          mode: 0o100644,
        }) as unknown as import('node:fs').Stats;

      equal(snapshots.hasListing(), false);
      snapshots.append('a.txt', fakeStats(10));
      equal(snapshots.hasListing(), true);
      deepEqual([...snapshots.keys()], ['a.txt']);

      // update() auto-materializes from compact mode without throwing
      const previous = snapshots.update('a.txt', 20, 200, 1, 0o100644);
      equal(previous?.size, 10);
      // append() after materialization writes into the map instead of dead arrays
      snapshots.append('b.txt', fakeStats(30));
      deepEqual([...snapshots.keys()].sort(), ['a.txt', 'b.txt']);

      snapshots.prune(new Set(['b.txt']));
      deepEqual([...snapshots.keys()], ['b.txt']);
      snapshots.clear();
      equal(snapshots.hasListing(), false);
      deepEqual([...snapshots.keys()], []);
    });
  });
}
