import { $, build$ } from "@david/dax";
import { expect } from "@std/expect";
import { stripAnsiCode } from "@std/fmt/colors";
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { stub } from "@std/testing/mock";
import { cleanup } from "../main.ts";
import type { MultiSelectParams } from "../multi_select.ts";
import { ui } from "../prompt.ts";

/**
 * Summarize a prompt's choices once every `git status` has finished, so labels are final.
 */
const describePrompt = async ({ message, choices }: MultiSelectParams) => {
  await Promise.all(choices.map((choice) => choice.warning));
  return {
    message,
    choices: choices.map(({ label, selected, extra }) => ({ text: label(), selected, extra })),
  };
};

/**
 * Answer each prompt in turn, waiting for every `git status` first like the real prompt does for
 * checked choices, so that worktrees are never deleted while their status is being read.
 */
const answers = (...results: number[][]) => {
  const remaining = results.values();
  return async ({ choices }: MultiSelectParams): Promise<number[]> => {
    await Promise.all(choices.map((choice) => choice.warning));
    const { done, value } = remaining.next();
    if (done) {
      throw new Error("Unexpected prompt");
    }
    return value;
  };
};

let cwd: string;
// The temp root and the local main worktree, captured so post-run assertions can target the repo
// with `-C`: cleanup moves the working directory to a surviving main worktree before deleting worktrees.
let root: string;
let local: string;

beforeEach(async () => {
  cwd = Deno.cwd();

  $.setPrintCommand(true);

  const dir = await Deno.makeTempDir();
  root = dir;
  local = `${dir}/local`;
  await Deno.mkdir(`${dir}/remote`);

  Deno.chdir(`${dir}/remote`);
  await $`git init --initial-branch main`;
  await $`git commit --allow-empty -m "Root"`;

  await $`git clone . ${dir}/local`;
  Deno.chdir(`${dir}/local`);
  await $`git config push.autoSetupRemote true`;

  await $`git worktree add ${dir}/cleanup-1 -b cleanup-test-1`;
  await $`git worktree add ${dir}/cleanup-2 -b cleanup-test-2`;
  await $`git worktree add ${dir}/cleanup-3 -b cleanup-test-3`;
  await $`git worktree add ${dir}/cleanup-4 -b cleanup-test-4`;
  await $`git worktree add ${dir}/cleanup-5 -d`;

  Deno.chdir(`${dir}/cleanup-1`);
  await $`git push`;
  await Deno.writeFile("file.txt", new Uint8Array());
  await $`git push origin --delete cleanup-test-1`;
  await $`git branch cleanup-test-1-backup`;
  await $`git branch cleanup-test-1-backup2`;
  await $`git branch cleanup-test-1-backup3`;
  await $`git branch orphan-backup3`;
  await $`git config set cleanup.ignoredBranches cleanup-test-1-backup2`;

  Deno.chdir(`${dir}/cleanup-2`);
  await $`git push`;
  await $`git push origin --delete cleanup-test-2`;

  Deno.chdir(`${dir}/cleanup-3`);
  await $`git push`;
  await $`git push origin --delete cleanup-test-3`;

  // Start in a worktree that will be deleted
  Deno.chdir(`${dir}/cleanup-2`);
});

afterEach(() => {
  // Restore the current working directory
  Deno.chdir(cwd);
});

describe("cleanup E2E", () => {
  it("runs cleanup", async () => {
    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers(
        [1], // remove cleanup-2
        [0, 1, 2, 3, 6], // skip cleanup-test-2, cleanup-test-3, and cleanup-test-4
        [],
        [],
      ),
    );
    await cleanup($, ["."]);

    expect(multiSelectStub.calls.length).toBe(2);
    expect(await describePrompt(multiSelectStub.calls[0]!.args[0])).toMatchObject({
      message: "Which worktrees do you want to clean up?",
      choices: [
        {
          selected: true,
          extra: false,
          text: expect.stringMatching(/cleanup-1 .+\(dirty\).+$/),
        },
        { selected: true, extra: false, text: expect.stringMatching(/cleanup-2$/) },
        { selected: true, extra: false, text: expect.stringMatching(/cleanup-3$/) },
        {
          selected: false,
          extra: false,
          text: expect.stringMatching(/cleanup-5 .+\(detached\).+$/),
        },
        { selected: false, extra: true, text: expect.stringMatching(/cleanup-4$/) },
      ],
    });
    expect(await describePrompt(multiSelectStub.calls[1]!.args[0])).toEqual({
      message: "Which branches do you want to clean up?",
      choices: [
        { selected: true, extra: false, text: "cleanup-test-1" },
        { selected: true, extra: false, text: "cleanup-test-1-backup" },
        { selected: false, extra: false, text: "cleanup-test-1-backup2" },
        { selected: true, extra: false, text: "cleanup-test-1-backup3" },
        { selected: true, extra: false, text: "cleanup-test-2" },
        { selected: true, extra: false, text: "cleanup-test-3" },
        { selected: true, extra: false, text: "orphan-backup3" },
        { selected: false, extra: true, text: "cleanup-test-4" },
      ],
    });

    expect(await $`git -C ${local} worktree list`.text()).toMatch(
      /^[^ ]+local .+ \[main\]\n[^ ]+cleanup-1 .+ \(detached HEAD\)\n[^ ]+cleanup-3 .+ \[cleanup-test-3\]\n[^ ]+cleanup-4 .+ \[cleanup-test-4\]$/gm,
    );
    expect(await $`git -C ${root}/cleanup-1 config get --worktree cleanup.ignore`.text()).toEqual(
      "true",
    );
    expect((await $`git -C ${local} branch`.lines()).toSorted()).toEqual([
      "  cleanup-test-2",
      "* main",
      "+ cleanup-test-3",
      "+ cleanup-test-4",
    ]);
    expect(await $`git -C ${local} config get cleanup.ignoredBranches`.text()).toEqual(
      "cleanup-test-2 cleanup-test-3",
    );

    await cleanup($, [local]);

    // Test that the deselected worktrees start out as deselected the next time
    expect(multiSelectStub.calls.length).toBe(4);
    expect(await describePrompt(multiSelectStub.calls[2]!.args[0])).toMatchObject({
      message: "Which worktrees do you want to clean up?",
      choices: [
        { selected: false, extra: false, text: expect.stringMatching(/cleanup-3$/) },
        {
          selected: false,
          extra: false,
          text: expect.stringMatching(/cleanup-1 .+\(detached\).+\(dirty\).+$/),
        },
        {
          selected: false,
          extra: false,
          text: expect.stringMatching(/cleanup-5 .+\(detached\).+$/),
        },
        { selected: false, extra: true, text: expect.stringMatching(/cleanup-4$/) },
      ],
    });
    expect(await describePrompt(multiSelectStub.calls[3]!.args[0])).toEqual({
      message: "Which branches do you want to clean up?",
      choices: [
        { selected: false, extra: false, text: "cleanup-test-2" },
        { selected: false, extra: false, text: "cleanup-test-3" },
        { selected: false, extra: true, text: "cleanup-test-4" },
      ],
    });
  });
});

/**
 * Create a repo named `name` with a single removable branch (`feature`, whose upstream has been
 * deleted) and return the path of its main worktree. The directory basename is `name` so combined
 * branch prompts can tell repos apart.
 */
const setupRepo = async (name: string): Promise<string> => {
  const dir = await Deno.makeTempDir();
  const remote = `${dir}/remote`;
  const local = `${dir}/${name}`;

  await Deno.mkdir(remote);
  await $`git -C ${remote} init --initial-branch main`;
  await $`git -C ${remote} commit --allow-empty -m Root`;

  await $`git clone ${remote} ${local}`;
  await $`git -C ${local} config push.autoSetupRemote true`;
  await $`git -C ${local} switch -c feature`;
  await $`git -C ${local} push`;
  await $`git -C ${local} push origin --delete feature`;
  await $`git -C ${local} switch main`;

  return local;
};

/**
 * Create a repo named `name` with a worktree checked out on a branch (`feat`) whose upstream has
 * been deleted, making the worktree removable. Return the main worktree and the worktree paths.
 */
const setupRepoWithWorktree = async (
  name: string,
): Promise<{ repo: string; worktree: string }> => {
  const dir = await Deno.makeTempDir();
  const remote = `${dir}/remote`;
  const repo = `${dir}/${name}`;
  const worktree = `${dir}/${name}-wt`;

  await Deno.mkdir(remote);
  await $`git -C ${remote} init --initial-branch main`;
  await $`git -C ${remote} commit --allow-empty -m Root`;

  await $`git clone ${remote} ${repo}`;
  await $`git -C ${repo} config push.autoSetupRemote true`;
  await $`git -C ${repo} worktree add ${worktree} -b feat`;
  await $`git -C ${worktree} push`;
  await $`git -C ${repo} push origin --delete feat`;

  return { repo, worktree };
};

describe("cleanup suggestions E2E", () => {
  it("does not ignore old worktrees that were left unselected", async () => {
    const dir = await Deno.makeTempDir();
    const remote = `${dir}/remote`;
    const repo = `${dir}/project`;
    const worktree = `${dir}/old-wt`;
    await $`git init --initial-branch main ${remote}`;
    await $`git -C ${remote} commit --allow-empty -m Root`;
    await $`git clone ${remote} ${repo}`;
    await $`git -C ${repo} worktree add ${worktree} -b old`;
    await $`git -C ${worktree} push --set-upstream origin old`;
    const created = new Date(Date.now() - 100.5 * 86_400_000);
    await Deno.utime(`${worktree}/.git`, created, created);

    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers([], [], [], []),
    );
    await cleanup($, [repo]);
    expect(await describePrompt(multiSelectStub.calls[0]!.args[0])).toMatchObject({
      choices: [
        {
          selected: false,
          extra: false,
          text: expect.stringMatching(/old-wt .+\(100 days old\).+$/),
        },
      ],
    });

    await $`git -C ${remote} branch -D old`;
    await cleanup($, [repo]);
    expect(await describePrompt(multiSelectStub.calls[2]!.args[0])).toMatchObject({
      choices: [{ selected: true, extra: false, text: expect.stringMatching(/old-wt$/) }],
    });
  });
});

/** Add an empty commit made `age` days ago to the branch checked out in `dir` */
const commitDaysAgo = async (dir: string, age: number): Promise<void> => {
  await $`git -C ${dir} commit --allow-empty -m Change`
    .env("GIT_COMMITTER_DATE", new Date(Date.now() - (age + 0.5) * 86_400_000).toISOString());
};

describe("cleanup old branches E2E", () => {
  it("suggests old branches that are not in use", async () => {
    const dir = await Deno.makeTempDir();
    const remote = `${dir}/remote`;
    const repo = `${dir}/project`;
    await $`git init --initial-branch trunk ${remote}`;
    await commitDaysAgo(remote, 300);
    await $`git clone ${remote} ${repo}`;

    await $`git -C ${repo} switch -c unpushed`;
    await commitDaysAgo(repo, 100);
    await $`git -C ${repo} branch checked-out`;
    await $`git -C ${repo} branch bisect`;
    await $`git -C ${repo} branch rebase`;
    await $`git -C ${repo} switch -c pushed trunk`;
    await commitDaysAgo(repo, 200);
    await $`git -C ${repo} push --set-upstream origin pushed`;
    await $`git -C ${repo} switch -c current trunk`;
    await $`git -C ${repo} commit --allow-empty -m Recent`;
    await $`git -C ${repo} branch recent`;

    await $`git -C ${repo} worktree add ${dir}/checked-out checked-out`;
    await $`git -C ${repo} worktree add ${dir}/bisect bisect`;
    await $`git -C ${dir}/bisect bisect start`;
    await $`git -C ${dir}/bisect switch --detach`;
    await $`git -C ${repo} worktree add ${dir}/rebase rebase`;
    await $`git -C ${dir}/rebase rebase --force-rebase -x false trunk`.noThrow();

    using multiSelectStub = stub(ui, "multiSelect", answers([], []));
    await cleanup($, [repo]);

    const { choices } = await describePrompt(multiSelectStub.calls[1]!.args[0]);
    const labels = (extra: boolean) =>
      choices.filter((choice) => choice.extra === extra).map(({ text }) => stripAnsiCode(text));
    expect(labels(false)).toEqual([
      "pushed (200 days old)",
      "unpushed (100 days old) (1 unpushed)",
    ]);
    // Git's branch order depends on the user's branch.sort config
    expect(labels(true).toSorted()).toEqual(["bisect", "checked-out", "rebase", "recent", "trunk"]);
    expect(choices.some(({ selected }) => selected)).toBe(false);
    // Leaving a suggested branch unselected does not ignore it
    expect(await $`git -C ${repo} config get cleanup.ignoredBranches`.text()).toEqual("");
  });

  it("suggests an old branch once its worktree is deleted", async () => {
    const dir = await Deno.makeTempDir();
    const repo = `${dir}/project`;
    const worktree = `${dir}/old-wt`;
    await $`git init --initial-branch main ${repo}`;
    await commitDaysAgo(repo, 100);
    await $`git -C ${repo} worktree add ${worktree} -b old`;
    const created = new Date(Date.now() - 100.5 * 86_400_000);
    await Deno.utime(`${worktree}/.git`, created, created);

    using multiSelectStub = stub(ui, "multiSelect", answers([0], [0]));
    await cleanup($, [repo]);

    expect(await describePrompt(multiSelectStub.calls[1]!.args[0])).toMatchObject({
      choices: [{ selected: false, extra: false, text: expect.stringMatching(/^old /) }],
    });
    expect(await $`git -C ${repo} branch`.lines()).toEqual(["* main"]);
  });
});

describe("cleanup worktree labels E2E", () => {
  it("labels worktrees by state and hides unsafe ones", async () => {
    const dir = await Deno.makeTempDir();
    const repo = `${dir}/project`;
    await $`git init --initial-branch main ${repo}`;
    await $`git -C ${repo} commit --allow-empty -m Root`;
    await $`git -C ${repo} worktree add -d ${dir}/idle`;
    await $`git -C ${repo} worktree add -d ${dir}/kept`;
    await $`git -C ${repo} worktree lock ${dir}/kept`;
    await $`git -C ${repo} worktree add ${dir}/rebase -b rebase`;
    await $`git -C ${dir}/rebase commit --allow-empty -m Change`;
    await $`git -C ${dir}/rebase rebase --force-rebase -x false main`.noThrow();

    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers([], []),
    );
    await cleanup($, [repo]);

    const { choices } = await describePrompt(multiSelectStub.calls[0]!.args[0]);
    const rows = choices.map(({ text, extra }) => [stripAnsiCode(text).split("/").at(-1), extra]);
    expect(rows.toSorted()).toEqual([
      ["idle (detached)", false],
      ["kept (locked) (detached)", true],
      ["rebase (rebasing)", true],
    ]);
  });
});

describe("cleanup empty repo E2E", () => {
  it("skips the branch prompt in a repo with no commits", async () => {
    const repo = await Deno.makeTempDir();
    await $`git init ${repo}`;
    using multiSelectStub = stub(ui, "multiSelect");
    await cleanup($, [repo]);
    expect(multiSelectStub.calls.length).toBe(0);
  });
});

describe("cleanup multi-repo E2E", () => {
  it("prompts once for all branches across repos and ignores non-repo directories", async () => {
    const [repoA, repoB, notARepo] = await Promise.all([
      setupRepo("project-a"),
      setupRepo("project-b"),
      Deno.makeTempDir(),
    ]);

    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers(
        [0, 1], // remove both repos' feature branches
      ),
    );

    await cleanup($, [repoA, repoB, notARepo]);

    expect(multiSelectStub.calls.length).toBe(1);
    expect(await describePrompt(multiSelectStub.calls[0]!.args[0])).toEqual({
      message: "Which branches do you want to clean up?",
      choices: [
        { selected: true, extra: false, text: "project-a: feature" },
        { selected: true, extra: false, text: "project-b: feature" },
      ],
    });
    expect((await $`git -C ${repoA} branch`.lines()).toSorted()).toEqual(["* main"]);
    expect((await $`git -C ${repoB} branch`.lines()).toSorted()).toEqual(["* main"]);
  });

  it("prompts once for all removable worktrees across repos", async () => {
    const [a, b] = await Promise.all([
      setupRepoWithWorktree("project-a"),
      setupRepoWithWorktree("project-b"),
    ]);

    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers(
        [0, 1], // remove both repos' worktrees
        [], // keep both repos' feature branches
      ),
    );

    await cleanup($, [a.repo, b.repo]);

    expect(await describePrompt(multiSelectStub.calls[0]!.args[0])).toMatchObject({
      message: "Which worktrees do you want to clean up?",
      choices: [
        { selected: true, text: expect.stringMatching(/project-a-wt$/) },
        { selected: true, text: expect.stringMatching(/project-b-wt$/) },
      ],
    });
    expect(await $`git -C ${a.repo} worktree list`.text()).toMatch(/^[^ ]+project-a .+\[main\]$/gm);
    expect(await $`git -C ${b.repo} worktree list`.text()).toMatch(/^[^ ]+project-b .+\[main\]$/gm);
  });

  it("prompts for missing worktrees", async () => {
    const { repo, worktree } = await setupRepoWithWorktree("project-a");
    await Deno.remove(worktree, { recursive: true });

    using multiSelectStub = stub(
      ui,
      "multiSelect",
      answers(
        [0], // remove the missing worktree
        [0], // remove the feat branch
      ),
    );

    await cleanup($, [repo]);

    expect(await describePrompt(multiSelectStub.calls[0]!.args[0])).toMatchObject({
      message: "Which worktrees do you want to clean up?",
      choices: [
        { selected: true, text: expect.stringMatching(/project-a-wt .+\(missing\).+$/) },
      ],
    });
    expect(await $`git -C ${repo} worktree list`.text()).toMatch(/^[^ ]+project-a .+\[main\]$/gm);
    expect(await $`git -C ${repo} branch`.lines()).toEqual(["* main"]);
  });
});

describe("cleanup fetch E2E", () => {
  /** Run cleanup without removing anything, returning its warnings and git's uncaptured stderr */
  const runCleanup = async (paths: string[]) => {
    const decoder = new TextDecoder();
    let stderr = "";
    const capturing$ = build$({
      commandBuilder: (builder) =>
        builder.stderr({
          writeSync: (chunk: Uint8Array) => {
            stderr += decoder.decode(chunk);
            return chunk.length;
          },
        }),
    });
    using logStub = stub(console, "log");
    using errorStub = stub(console, "error");
    using multiSelectStub = stub(ui, "multiSelect", () => Promise.resolve([]));
    await cleanup(capturing$, paths);
    return {
      stderr,
      logs: logStub.calls.map(({ args }) => args[0]),
      warnings: errorStub.calls.map(({ args }) => stripAnsiCode(args[0])),
      prompts: multiSelectStub.calls.map(({ args }) => args[0]),
    };
  };

  it("hides the output of a successful fetch", async () => {
    const repo = await setupRepo("project-a");
    await $`git -C ${repo}/../remote branch new-upstream`;

    const { stderr, logs, warnings } = await runCleanup([repo]);

    expect(await $`git -C ${repo} branch --remotes`.text()).toContain("origin/new-upstream");
    expect(stderr).toBe("");
    expect(logs).toEqual(["Fetching…"]);
    expect(warnings).toEqual([]);
  });

  it("warns about only the repo that failed to fetch and still prompts", async () => {
    const [repoA, repoB] = await Promise.all([setupRepo("project-a"), setupRepo("project-b")]);
    await $`git -C ${repoB} remote set-url origin ${repoB}/nonexistent`;

    const { stderr, warnings, prompts } = await runCleanup([repoA, repoB]);

    expect(stderr).toBe("");
    expect(warnings).toEqual([
      expect.stringMatching(
        /^Could not fetch project-b, so its branches may be out of date\nfatal: .*nonexistent/,
      ),
    ]);
    expect(prompts.map(({ choices }) => choices.map(({ label }) => label()))).toEqual([
      ["project-a: feature", "project-b: feature"],
    ]);
  });

  it("fetches a repo once when given several of its worktrees", async () => {
    const { repo, worktree } = await setupRepoWithWorktree("project-a");
    await $`git -C ${repo} remote set-url origin ${repo}/nonexistent`;

    const { warnings } = await runCleanup([repo, worktree]);

    expect(warnings.length).toBe(1);
  });

  it("does not mention fetching when no path is a repo", async () => {
    const { logs } = await runCleanup([await Deno.makeTempDir()]);
    expect(logs).toEqual(["Nothing to clean up"]);
  });
});
