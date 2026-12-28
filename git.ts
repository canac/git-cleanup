import type { $Type } from "@david/dax";
import { firstNotNullishOf, mapNotNullish } from "@std/collections";
import { join } from "@std/path";
import { isNotNull, stripPrefix } from "./lib.ts";

/** Worktrees and branches older than this many days are suggested for removal */
export const MAX_AGE_DAYS = 90;

interface Worktree {
  path: string;
  /** Whether the worktree has a detached HEAD */
  detached: boolean;
  locked: boolean;
  missing: boolean;
}

export interface Repo {
  /** Absolute path of the repo's main worktree */
  main: string;
  /** The repo's linked worktrees */
  worktrees: Worktree[];
}

export type Operation = "rebasing" | "bisecting";

export interface WorktreeState extends Worktree {
  /** Whether the worktree's branch was deleted upstream or its directory is missing */
  removable: boolean;
  /** Whether a removable worktree was manually ignored from cleanup during a past run */
  ignored: boolean;
  /** The git operation that a detached worktree is in the middle of */
  operation: Operation | null;
  /** Whether a worktree that isn't removable is worth suggesting because it is old or detached */
  suggested: boolean;
  /** Days since the worktree was created, or null if it is removable or its age is unknown */
  age: number | null;
}

const daysSince = (timestamp: number): number => Math.floor((Date.now() - timestamp) / 86_400_000);

/**
 * Return how many full days ago a worktree was created, or null if that cannot be determined.
 */
export const getWorktreeAge = async (path: string): Promise<number | null> => {
  try {
    // Git writes a linked worktree's .git file once, when it creates the worktree
    const { birthtime, mtime } = await Deno.stat(join(path, ".git"));
    // Moving or repairing a worktree can update mtime, and some filesystems lack birthtime
    const times = [birthtime, mtime].filter(isNotNull).map((time) => time.getTime());
    return times.length === 0 ? null : daysSince(Math.min(...times));
  } catch {
    return null;
  }
};

/**
 * Return the unfinished git operation that detached a worktree's HEAD, or null if there is none.
 */
const getOperation = async ($: $Type, path: string): Promise<Operation | null> => {
  const gitDir = await $`git -C ${path} rev-parse --absolute-git-dir`.quiet().text();
  const exists = (name: string) => Deno.stat(join(gitDir, name)).then(() => true, () => false);
  const [rebaseMerge, rebaseApply, bisect] = await Promise.all(
    ["rebase-merge", "rebase-apply", "BISECT_LOG"].map(exists),
  );
  return rebaseMerge || rebaseApply ? "rebasing" : bisect ? "bisecting" : null;
};

type SortableState = Pick<WorktreeState, "removable" | "suggested" | "age">;

/**
 * Sort removable worktrees or branches first, then suggested ones from oldest to newest, then the
 * rest.
 */
export const compareStates = (a: SortableState, b: SortableState): number => {
  const rank = ({ removable, suggested }: SortableState) => removable ? 0 : suggested ? 1 : 2;
  return rank(a) - rank(b) || (a.suggested ? (b.age ?? 0) - (a.age ?? 0) : 0);
};

/**
 * Classify each worktree as removable (its checked out branch has been deleted upstream or its
 * directory is missing), suggested (it is old or detached, and not locked or in the middle of a git
 * operation), or neither. Worktrees whose git metadata is unreadable are left out because git cannot
 * remove them anyway.
 */
export const getWorktreeStates = async (
  $: $Type,
  worktrees: Worktree[],
): Promise<WorktreeState[]> => {
  const states = await Promise.all(worktrees.map(async (worktree) => {
    if (worktree.missing) {
      return {
        ...worktree,
        removable: true,
        ignored: false,
        operation: null,
        suggested: false,
        age: null,
      };
    }

    const branch = await $`git -C ${worktree.path} branch --format '%(upstream:track) %(HEAD)'`
      .quiet()
      .noThrow();
    if (branch.code !== 0) {
      return null;
    }

    // If the worktree's current branch is deleted upstream, its entry will be [gone] *
    const removable = branch.stdout.split("\n").some((line) => line === "[gone] *");
    const ignored = removable &&
      await $`git -C ${worktree.path} config get --worktree cleanup.ignore`
        // Suppress errors if worktreeConfig is not enabled
        .quiet("stderr")
        .noThrow()
        .text().then((ignore) => ignore === "true");
    const operation = worktree.detached ? await getOperation($, worktree.path) : null;
    const age = removable ? null : await getWorktreeAge(worktree.path);
    const suggested = !removable && !worktree.locked && operation === null &&
      (worktree.detached || (age !== null && age > MAX_AGE_DAYS));
    return { ...worktree, removable, ignored, operation, suggested, age };
  }));

  return states.filter(isNotNull);
};

/**
 * Return whether a worktree has uncommitted changes. A worktree whose status cannot be read counts
 * as dirty so it is never force-removed without a warning.
 */
export const isDirty = async ($: $Type, path: string): Promise<boolean> => {
  // Skip the index refresh lock so this background status never blocks other git commands
  const status = await $`git -C ${path} --no-optional-locks status --porcelain`.quiet().noThrow();
  return status.code !== 0 || status.stdout.length > 0;
};

/**
 * List a repo's worktrees: its main worktree and any linked worktrees, or null if `dir` isn't a git
 * repo.
 */
export const getWorktrees = async (
  $: $Type,
  dir: string,
): Promise<Repo | null> => {
  const output = await $`git -C ${dir} worktree list --porcelain`.quiet("stderr").noThrow().text();
  const entries = mapNotNullish(output.split("\n\n"), (section) => {
    const lines = section.split("\n");
    const path = firstNotNullishOf(lines, (line) => stripPrefix(line, "worktree "));
    return path === undefined ? null : {
      path,
      detached: lines.includes("detached"),
      locked: lines.some((line) => line.startsWith("locked")),
      missing: lines.some((line) => line.startsWith("prunable")),
    };
  });

  // The first entry is always the main worktree
  const [main, ...worktrees] = entries;
  return main === undefined ? null : { main: main.path, worktrees };
};

/**
 * Delete worktrees.
 */
export const deleteWorktrees = async ($: $Type, dir: string, paths: string[]): Promise<void> => {
  if (paths.length === 0) {
    return;
  }

  await Promise.all(
    // The second --force overrides a lock
    paths.map((path) => $`git -C ${dir} worktree remove ${path} --force --force`.printCommand()),
  );
};

/**
 * Mark worktrees as ignored.
 */
export const ignoreWorktrees = async ($: $Type, dir: string, paths: string[]): Promise<void> => {
  if (paths.length === 0) {
    return;
  }

  await $`git -C ${dir} config set extensions.worktreeconfig true`;
  await Promise.all(
    paths.map((path) => $`git -C ${path} config set --worktree cleanup.ignore true`),
  );
};

export interface BranchState {
  name: string;
  /**
   * Whether the branch is merged upstream, is a backup branch of a branch merged upstream, or is an
   * orphaned backup branch
   */
  removable: boolean;
  /** Whether a removable branch was unselected during a past run */
  ignored: boolean;
  /** Whether a branch that isn't removable is worth suggesting because it is old and not in use */
  suggested: boolean;
  /** Days since the branch's last commit */
  age: number;
  /** How many of a suggested branch's commits are not on any remote, or 0 if it isn't suggested */
  unpushed: number;
}

/**
 * Return the name of the repo's default branch, assuming `main` if the remote's is unknown.
 */
const getDefaultBranch = async ($: $Type, dir: string): Promise<string> => {
  const ref = await $`git -C ${dir} symbolic-ref --quiet refs/remotes/origin/HEAD`.noThrow().text();
  return stripPrefix(ref, "refs/remotes/origin/") ?? "main";
};

/**
 * Return the branches being rebased or bisected in any worktree. Git reports those worktrees as
 * detached, but still refuses to delete the branches.
 */
const getOperationBranches = async ($: $Type, dir: string): Promise<Set<string>> => {
  const repo = await getWorktrees($, dir);
  const paths = (repo?.worktrees ?? [])
    .filter(({ detached, missing }) => detached && !missing)
    .map(({ path }) => path);
  const branches = await Promise.all([dir, ...paths].map(async (path) => {
    const gitDir = await $`git -C ${path} rev-parse --absolute-git-dir`.quiet().noThrow().text();
    const files = await Promise.all(
      [
        "rebase-merge/head-name",
        "rebase-merge/update-refs",
        "rebase-apply/head-name",
        "BISECT_START",
      ]
        .map((name) => Deno.readTextFile(join(gitDir, name)).catch(() => "")),
    );
    // BISECT_START has a short branch name, and the other files have full refs
    return files.join("\n").split("\n").map((line) => stripPrefix(line, "refs/heads/") ?? line);
  }));
  return new Set(branches.flat());
};

/**
 * Return how many of a branch's commits are not on any remote branch.
 */
const countUnpushed = async ($: $Type, dir: string, branch: string): Promise<number> =>
  Number(await $`git -C ${dir} rev-list --count ${`refs/heads/${branch}`} --not --remotes`.text());

/**
 * Return the repo's local branches and whether each can be cleaned up or is old enough to suggest.
 * The branch checked out in the main worktree is left out unless it is removable. The default branch
 * and branches in use by a worktree are never suggested.
 */
export const getBranches = async ($: $Type, dir: string): Promise<BranchState[]> => {
  const [branchLines, ignoredBranches, defaultBranch, operationBranches] = await Promise.all([
    // Branch names cannot contain spaces, so a space safely separates the fields
    $`git -C ${dir} branch --format '%(HEAD)%(refname:short) %(committerdate:unix) %(if)%(worktreepath)%(then)used%(end) %(upstream:track)'`
      .lines(),
    getIgnoredBranches($, dir).then((branches) => new Set(branches)),
    getDefaultBranch($, dir),
    getOperationBranches($, dir),
  ]);

  // A repo without any branches outputs a single empty line
  const entries = branchLines.filter((line) => line.length > 0).map((line) => {
    // %(HEAD) is "*" for the branch checked out in `dir` and " " otherwise
    const head = line.startsWith("*");
    const [name = "", date, used, ...track] = line.slice(1).split(" ");
    return {
      name,
      head,
      gone: track.join(" ") === "[gone]",
      inUse: used === "used" || operationBranches.has(name),
      age: daysSince(Number(date) * 1000),
    };
  });
  const branches = entries.map(({ name }) => name);
  const mergedBranches = entries.filter(({ gone }) => gone).map(({ name }) => name);

  const isRemovable = (branch: string): boolean => {
    // A branch can be deleted if it was deleted upstream or if it is a backup branch of a branch
    // deleted upstream
    const parentBranch = /^(.+)-backup\d*$/.exec(branch)?.[1];
    const merged = mergedBranches.some((mergedBranch) =>
      branch === mergedBranch || parentBranch === mergedBranch
    );
    // A branch can also be deleted if it is an orphaned backup branch
    return merged || (parentBranch !== undefined && !branches.includes(parentBranch));
  };

  const states = await Promise.all(entries.map(async ({ name, head, inUse, age }) => {
    const removable = isRemovable(name);
    if (head && !removable) {
      return null;
    }

    const ignored = removable && ignoredBranches.has(name);
    const suggested = !removable && !inUse && name !== defaultBranch && age > MAX_AGE_DAYS;
    const unpushed = suggested ? await countUnpushed($, dir, name) : 0;
    return { name, removable, ignored, suggested, age, unpushed };
  }));

  return states.filter(isNotNull);
};

/**
 * Return a list of the branches that were ignored in a previous run.
 */
export const getIgnoredBranches = async ($: $Type, dir: string): Promise<string[]> => {
  const branches = await $`git -C ${dir} config get cleanup.ignoredBranches`.noThrow().text();
  return branches.length > 0 ? branches.split(" ") : [];
};

/**
 * Save the list of branches that should be ignored in future runs.
 */
export const setIgnoredBranches = async (
  $: $Type,
  dir: string,
  branches: string[],
): Promise<void> => {
  await $`git -C ${dir} config set cleanup.ignoredBranches ${branches.join(" ")}`;
};

/**
 * Delete a list of branches.
 */
export const deleteBranches = async ($: $Type, dir: string, branches: string[]): Promise<void> => {
  if (branches.length === 0) {
    return;
  }

  // Detach any worktree using a branch being deleted
  const branchWorktrees = await getBranchWorktrees($, dir);
  const detaching = mapNotNullish(branches, (branch) => branchWorktrees.get(branch));
  await Promise.all(
    detaching.map((worktree) => $`git -C ${worktree} switch --detach`.printCommand()),
  );

  // Delete all branches at once
  await $`git -C ${dir} branch -D ${branches}`.printCommand();
};

/**
 * Return a map of checked out branches and their worktree path.
 */
export const getBranchWorktrees = async (
  $: $Type,
  dir: string,
): Promise<Map<string, string>> => {
  const sections = (await $`git -C ${dir} worktree list --porcelain`.text()).split("\n\n");

  return new Map(
    mapNotNullish(sections, (section) => {
      const lines = section.split("\n");
      // Find the worktree path
      const worktree = firstNotNullishOf(lines, (line) => stripPrefix(line, "worktree "));
      // Find the branch name
      const branch = firstNotNullishOf(lines, (line) => stripPrefix(line, "branch refs/heads/"));
      // The worktree line should always be present, but the branch line may be missing if the
      // worktree has a detached HEAD. If this is the case, return null so it will be filtered out.
      return worktree && branch ? [branch, worktree] as const : null;
    }),
  );
};
