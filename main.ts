import { dim, red, yellow } from "@std/fmt/colors";
import { basename, resolve } from "@std/path";
import $, { type $Type } from "@david/dax";
import {
  type BranchState,
  compareStates,
  deleteBranches,
  deleteWorktrees,
  getBranches,
  getWorktrees,
  getWorktreeStates,
  ignoreWorktrees,
  isDirty,
  MAX_AGE_DAYS,
  type Repo,
  setIgnoredBranches,
  type WorktreeState,
} from "./git.ts";
import { NotInteractive, prompt, PromptCancelled } from "./prompt.ts";
import { isNotNull } from "./lib.ts";
import { distinctBy } from "@std/collections";

interface WorktreeEntry extends WorktreeState {
  /** Whether the worktree has uncommitted changes, or undefined until `git status` finishes */
  dirty: boolean | undefined;
  /** Settles to `dirty` once `git status` finishes, or undefined for missing worktrees */
  status: Promise<boolean> | undefined;
}

interface RepoState {
  /** Absolute path of the repo's main worktree */
  main: string;
  /** The main worktree's directory name */
  name: string;
  worktrees: WorktreeEntry[];
}

/**
 * Fetch the latest upstream branches, warning on failure because stale branches can still be cleaned
 * up offline.
 */
const fetchRepo = async ($: $Type, main: string): Promise<void> => {
  const { code, stderr } = await $`git -C ${main} fetch --prune`.stderr("piped").noThrow();
  if (code !== 0) {
    const warning = `Could not fetch ${basename(main)}, so its branches may be out of date`;
    console.error(`${yellow(warning)}\n${dim(stderr.trim())}`);
  }
};

/**
 * Gather the worktrees of a repo. Each worktree's `git status` keeps running in the background after
 * this returns.
 */
const probeRepo = async (
  $: $Type,
  { main, worktrees: worktreePaths }: Repo,
): Promise<RepoState> => {
  // Fetch before deciding which worktrees and branches are removable
  await fetchRepo($, main);

  const worktreeStates = await getWorktreeStates($, worktreePaths);
  const worktrees = worktreeStates.map((state): WorktreeEntry => {
    const entry: WorktreeEntry = { ...state, dirty: undefined, status: undefined };
    if (!state.missing) {
      entry.status = isDirty($, state.path).then((dirty) => entry.dirty = dirty);
    }
    return entry;
  });
  return { main, name: basename(main), worktrees };
};

/**
 * Prompt for the worktrees across all repos, delete the selected ones, and ignore any
 * worktrees manually deselected so that they will start out unselected next time. Suggested
 * worktrees start out unselected, so leaving them that way does not ignore them.
 */
const cleanupWorktrees = async ($: $Type, repos: RepoState[]): Promise<void> => {
  const options = repos.flatMap((repo) =>
    repo.worktrees.map((worktree) => ({
      repo,
      worktree,
      selected: worktree.removable && !worktree.ignored && !worktree.locked,
      extra: !worktree.removable && !worktree.suggested,
      warning: worktree.status,
    }))
  ).toSorted((a, b) => compareStates(a.worktree, b.worktree));
  const { selected, deselected } = await prompt(
    "Which worktrees do you want to clean up?",
    "No removable worktrees.",
    options,
    ({ worktree: { path, missing, locked, dirty, suggested, detached, operation, age } }) =>
      [
        path,
        missing ? yellow("(missing)") : null,
        suggested && age !== null && age > MAX_AGE_DAYS ? dim(`(${age} days old)`) : null,
        locked ? yellow("(locked)") : null,
        operation ? red(`(${operation})`) : detached ? yellow("(detached)") : null,
        dirty ? red("(dirty)") : null,
        !missing && dirty === undefined ? dim("(checking…)") : null,
      ].filter(isNotNull).join(" "),
  );

  // Move to a directory that won't be deleted to avoid errors when running commands in a
  // non-existent deleting working directory
  if (selected[0]) {
    Deno.chdir(selected[0].repo.main);
  }

  await Promise.all(repos.map(async (repo) => {
    const selectedWorktrees = selected
      .filter((option) => option.repo === repo)
      .map(({ worktree }) => worktree.path);
    const deselectedWorktrees = deselected
      .filter((option) => option.repo === repo && !option.worktree.missing)
      .map(({ worktree }) => worktree.path);
    await Promise.all([
      deleteWorktrees($, repo.main, selectedWorktrees),
      ignoreWorktrees($, repo.main, deselectedWorktrees),
    ]);
  }));
};

/**
 * Prompt once for the branches across all repos, then delete the selected ones and remember the
 * unselected removable ones so they start out unselected next time. Suggested branches always start
 * out unselected, so they are not remembered.
 */
const cleanupBranches = async (
  $: $Type,
  repos: RepoState[],
  branches: { repo: RepoState; branch: BranchState }[],
): Promise<void> => {
  const multiRepo = repos.length > 1;
  const options = branches.map(({ repo, branch }) => ({
    repo,
    branch,
    selected: branch.removable && !branch.ignored,
    extra: !branch.removable && !branch.suggested,
  })).toSorted((a, b) => compareStates(a.branch, b.branch));
  const { selected, unselected } = await prompt(
    "Which branches do you want to clean up?",
    "No removable branches.",
    options,
    ({ repo, branch: { name, suggested, age, unpushed } }) =>
      [
        // Disambiguate branches by repo when cleaning up more than one
        multiRepo ? `${repo.name}: ${name}` : name,
        suggested ? dim(`(${age} days old)`) : null,
        unpushed > 0 ? red(`(${unpushed} unpushed)`) : null,
      ].filter(isNotNull).join(" "),
  );

  await Promise.all(repos.map(async (repo) => {
    const selectedBranches = selected
      .filter((option) => option.repo === repo)
      .map(({ branch }) => branch.name);
    const unselectedBranches = unselected
      .filter((option) => option.repo === repo && option.branch.removable)
      .map(({ branch }) => branch.name);
    await deleteBranches($, repo.main, selectedBranches);
    // Remember branches that were not selected so that they start out deselected next time
    await setIgnoredBranches($, repo.main, unselectedBranches);
  }));
};

/**
 * Clean up one or more repos. Present a single combined worktree prompt, then a single combined
 * branch prompt.
 */
export const cleanup = async ($: $Type, paths: string[]): Promise<void> => {
  // Cleanup changes the working directory and may remove a passed path, so resolve each path and
  // target its repo's main worktree, which is never a cleanup option
  const found = distinctBy(
    (await Promise.all(paths.map((path) => getWorktrees($, resolve(path))))).filter(isNotNull),
    (repo) => repo.main,
  );
  if (found.length > 0) {
    console.log("Fetching…");
  }
  const repos = await Promise.all(found.map((repo) => probeRepo($, repo)));

  await cleanupWorktrees($, repos);

  // Read branches last so that a branch whose worktree was just deleted can be suggested
  const branches = (await Promise.all(
    repos.map(async (repo) =>
      (await getBranches($, repo.main)).map((branch) => ({ repo, branch }))
    ),
  )).flat();
  if (branches.length === 0 && repos.every(({ worktrees }) => worktrees.length === 0)) {
    console.log("Nothing to clean up");
  }
  await cleanupBranches($, repos, branches);
};

if (import.meta.main) {
  // With no arguments, clean up the repo containing the current directory. Otherwise, clean up each
  // repo path.
  try {
    await cleanup($, Deno.args.length === 0 ? ["."] : Deno.args);
  } catch (error) {
    if (error instanceof PromptCancelled) {
      console.error(red("Cancelled"));
      Deno.exit(130);
    }
    if (error instanceof NotInteractive) {
      console.error(red(error.message));
      Deno.exit(1);
    }
    throw error;
  }
}
