# Cross-platform CI

Chokidar's watcher behavior must be exercised on real Linux, macOS, and Windows
filesystems. The CI matrix provisions fresh GitHub-hosted virtual machines for each run:

| Guest   | GitHub runner  | Filesystem under test   |
| ------- | -------------- | ----------------------- |
| Linux   | `ubuntu-24.04` | Native runner workspace |
| macOS   | `macos-15`     | Native runner workspace |
| Windows | `windows-2025` | Native runner workspace |

The test directory is deliberately not a Vagrant, SMB, VirtioFS, or host-shared mount.
Those layers can change or suppress filesystem notifications and would test the mount
implementation as much as Chokidar.

GitHub-hosted runners are used because each job receives a fresh VM and macOS remains on
Apple hardware. Public repositories receive standard hosted runners without Actions-minute
charges; private forks are subject to the account's Actions allowance.

## One-time setup

1. Install [GitHub CLI](https://cli.github.com/) and run `gh auth login`.
2. Ensure `.github/workflows/test-js.yml` is registered on the repository's default branch.
   Pushes and pull requests start the matrix automatically.
3. Give the authenticated account Actions access to the target repository.

The watcher script does not create a run, commit, or push code. It only locates the automatic
run for an identifiable pushed commit and follows it using read-only Actions access.

## Development loop

Run fast tests locally while editing. A push automatically starts the CI matrix:

```sh
git switch v6
git commit -am "WIP: watcher lifecycle"
git push -u origin v6
```

`npm run test:vms` verifies that tracked files are clean and the local and remote commits
match. It finds the automatic run for that commit, prints its URL, waits for the matrix,
and exits non-zero if any guest fails. Untracked files are ignored because they cannot be
part of the pushed commit.

Useful variants:

```sh
# Print the matching run without waiting for it.
npm run test:vms -- --no-wait

# Watch the automatic run for another pushed branch.
npm run test:vms -- --ref watcher-backends

# Watch a fork while verifying its `fork` remote.
npm run test:vms -- --remote fork --repo owner/chokidar
```

The matrix runs the latest releases of Node `22`, `24`, and `26` on every operating system. OS
and runtime differences therefore remain separable without a second workflow.

## What every VM run checks

Each guest performs, in order:

1. `npm ci`
2. `npm run build`
3. `npm pack --dry-run`
4. `npm test`
5. `node benchmark/compare.test.mjs`
6. A small backend-parity benchmark on Node 20.19, 22 and 24
7. An informational base/head scan comparison for pull requests on Node 20.19, 22 and 24

Building before testing is required because the tests import the generated root files,
not TypeScript directly. The matrix is configured with `fail-fast: false`, so a Linux
failure does not hide macOS or Windows results. A newer push for the same Git reference
cancels its older run to keep development feedback current.

## Pull request scan report

The comparison builds the exact event `base.sha` and `head.sha` separately. One harness
from the workflow checkout loads both built entry points, rather than using each revision's
benchmark code. It prints raw JSON in the job log and a table in the job summary. It needs
only the existing read-only workflow token; it does not post comments or use a baseline service.

The workload reuses the benchmark generator: 20,000 seed files, a balanced tree, 100 files
per leaf directory, the baseline scenario, an auxiliary ignored/nested file (not ignored in
this scenario), and the sample directory symlink. The parent generates one tree before any
measurement. Each revision/backend gets one fresh process. Both revisions use `atomic: false`,
with native per-directory, native-recursive, and polling backends; polling uses a 25 ms
interval. Other watch options keep their defaults. A native-recursive request may use the
watcher's platform fallback. The existing correctness smoke benchmark is unchanged.

- `readyMs`: elapsed milliseconds from calling `watch()` to its `ready` callback.
- `peakRssBytes`: `process.resourceUsage().maxRSS * 1024` read in that callback, before
  close or post-ready work. This is **process peak RSS through ready**, including Node startup,
  module imports, and the scan. It excludes the parent's fixture generation and is neither
  an isolated scan-allocation peak nor the old benchmark's post-GC RSS delta.

The report shows exact revisions, OS/Node, workload, filesystem type, raw values, and signed
head-minus-base differences. Missing, invalid, failed, or mismatched measurements are
unavailable; a zero time baseline has no percentage. A child has a 30-second limit and is
terminated on timeout before fixture cleanup. Preparation and reporting failures do not
weaken the existing build, test, or correctness-smoke checks.

**There is no performance threshold.** A slowdown does not fail the job. Filesystem caches
are not cleared; revision order alternates between backends. One sample cannot distinguish
a regression from runner noise or cache effects. Repeat same-revision runs and measure CI
cost before selecting any blocking tolerance or extending the workload.

For a local comparison, build both checkouts first, then run from the chosen harness checkout:

```sh
node benchmark/bench.mjs --compare /path/to/base/index.js BASE_SHA /path/to/head/index.js HEAD_SHA
node benchmark/compare.test.mjs
```

Replace the SHA placeholders with full 40-character commit hashes matching the built files.
An optional final file count allows a smaller smoke run; CI uses the 20,000-file default.

These machines are disposable test environments, not persistent interactive desktops.
Use the retained Actions logs and push a follow-up commit when diagnosing an OS-specific
case; the read-only helper cannot rerun jobs. If persistent macOS guests are ever
introduced, they must run on Apple-branded hardware; Linux-hosted macOS emulation is
intentionally outside this setup.
