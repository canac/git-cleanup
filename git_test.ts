import { type $Type, build$, CommandBuilder } from "@david/dax";
import { equal } from "@std/assert";
import { expect } from "@std/expect";
import { describe, it } from "@std/testing/bdd";
import {
  deleteBranches,
  deleteWorktrees,
  getBranches,
  getBranchWorktrees,
  getIgnoredBranches,
  getWorktrees,
  getWorktreeStates,
  ignoreWorktrees,
  isDirty,
  setIgnoredBranches,
} from "./git.ts";

interface ExpectedCall {
  args: string[];
  output?: string;
  error?: true;
}

interface Mock$Type extends $Type, Disposable {}

/**
 * Create a $ instance that intercepts and optionally mocks responses to `git` commands. The
 * returned $ instance is extended to be disposable. When used with the `using` keyword, it will
 * automatically verify that no expected calls remain at the end of the test when it is disposed.
 *
 * @param expectedCalls An array of expected calls to `git`. Each entry can be an array of the
 * expected arguments for the call or an `ExpectedCall` object to mock the output and/or status
 * code of the call.
 */
const mock$ = (expectedCalls: (string[] | ExpectedCall)[]): Mock$Type => {
  const calls: string[][] = [];
  // Clone the array and convert args arrays to ExpectedCall objects
  const remainingCalls = expectedCalls.map((call) => Array.isArray(call) ? { args: call } : call);
  const commandBuilder = new CommandBuilder()
    .clearEnv()
    .registerCommand(
      "git",
      ({ args, stdout }) => {
        calls.push(args);

        const expectedCall = remainingCalls[0];
        if (!expectedCall || !equal(expectedCall.args, args)) {
          throw new Error(
            `Unexpected git call

Expected call: ${expectedCall ? Deno.inspect(expectedCall.args) : "none"}
Actual call:   ${Deno.inspect(args)}
All calls:
${calls.map((call) => Deno.inspect(call)).join("\n")}`,
          );
        }
        remainingCalls.shift();

        if (expectedCall.output) {
          stdout.writeText(expectedCall.output);
        }

        return { code: expectedCall.error ? 1 : 0 };
      },
    );

  return build$({
    commandBuilder,
    extras: {
      [Symbol.dispose]() {
        expect(remainingCalls).toEqual([]);
      },
    },
  });
};

const worktreeListOutput = `worktree /dev/project
HEAD 0000000000000000000000000000000000000000
branch refs/heads/main

worktree /dev/worktree-1
HEAD 1111111111111111111111111111111111111111
branch refs/heads/worktree-1

worktree /dev/worktree-2
HEAD 2222222222222222222222222222222222222222
branch refs/heads/worktree-2

worktree /dev/worktree-3
HEAD 3333333333333333333333333333333333333333
detached

worktree /dev/worktree-4
HEAD 4444444444444444444444444444444444444444
branch refs/heads/worktree-4
locked reason

worktree /dev/worktree-5
HEAD 5555555555555555555555555555555555555555
branch refs/heads/worktree-5
prunable gitdir file points to non-existent location
`;

const dir = "/dev/project";

describe("getWorktrees", () => {
  it("returns the main worktree and the linked worktrees", async () => {
    using $ = mock$([
      { args: ["-C", dir, "worktree", "list", "--porcelain"], output: worktreeListOutput },
    ]);
    expect(await getWorktrees($, dir)).toEqual({
      main: "/dev/project",
      worktrees: [
        { path: "/dev/worktree-1", locked: false, missing: false },
        { path: "/dev/worktree-2", locked: false, missing: false },
        { path: "/dev/worktree-3", locked: false, missing: false },
        { path: "/dev/worktree-4", locked: true, missing: false },
        { path: "/dev/worktree-5", locked: false, missing: true },
      ],
    });
  });

  it("returns null when the directory is not a git repo", async () => {
    using $ = mock$([
      { args: ["-C", dir, "worktree", "list", "--porcelain"], error: true },
    ]);
    expect(await getWorktrees($, dir)).toBeNull();
  });
});

describe("deleteWorktrees", () => {
  it("deletes the worktrees", async () => {
    using $ = mock$([
      ["-C", "/dev/main", "worktree", "remove", "/dev/worktree-1", "--force", "--force"],
      ["-C", "/dev/main", "worktree", "remove", "/dev/worktree-2", "--force", "--force"],
    ]);
    await deleteWorktrees($, "/dev/main", ["/dev/worktree-1", "/dev/worktree-2"]);
  });

  it("does nothing when there are no worktrees to delete", async () => {
    using $ = mock$([]);
    await deleteWorktrees($, "/dev/main", []);
  });
});

describe("ignoreWorktrees", () => {
  it("marks the worktrees as ignored", async () => {
    using $ = mock$([
      ["-C", dir, "config", "set", "extensions.worktreeconfig", "true"],
      ["-C", "/dev/worktree-1", "config", "set", "--worktree", "cleanup.ignore", "true"],
      ["-C", "/dev/worktree-2", "config", "set", "--worktree", "cleanup.ignore", "true"],
    ]);
    await ignoreWorktrees($, dir, ["/dev/worktree-1", "/dev/worktree-2"]);
  });

  it("does nothing when there are no worktrees to remove", async () => {
    using $ = mock$([]);
    await ignoreWorktrees($, dir, []);
  });
});

describe("getWorktreeStates", () => {
  it("returns every worktree with its removable and ignored state", async () => {
    using $ = mock$(
      [
        {
          args: ["-C", "/dev/worktree-1", "branch", "--format", "%(upstream:track) %(HEAD)"],
          output: "[gone] *", // current branch is deleted upstream
        },
        {
          args: ["-C", "/dev/worktree-2", "branch", "--format", "%(upstream:track) %(HEAD)"],
          output: "[gone] *", // current branch is deleted upstream
        },
        {
          args: ["-C", "/dev/worktree-3", "branch", "--format", "%(upstream:track) %(HEAD)"],
          output: " *\n[gone]", // a different branch is deleted upstream
        },
        {
          args: ["-C", "/dev/worktree-1", "config", "get", "--worktree", "cleanup.ignore"],
          output: "true",
        },
        {
          args: ["-C", "/dev/worktree-2", "config", "get", "--worktree", "cleanup.ignore"],
          output: "false",
        },
      ],
    );

    expect(
      await getWorktreeStates($, [
        { path: "/dev/worktree-1", locked: false, missing: false },
        { path: "/dev/worktree-2", locked: false, missing: false },
        { path: "/dev/worktree-3", locked: false, missing: false },
      ]),
    )
      .toEqual([
        { path: "/dev/worktree-1", removable: true, ignored: true, missing: false, locked: false },
        { path: "/dev/worktree-2", removable: true, ignored: false, missing: false, locked: false },
        {
          path: "/dev/worktree-3",
          removable: false,
          ignored: false,
          missing: false,
          locked: false,
        },
      ]);
  });

  it("treats missing worktrees as removable", async () => {
    using $ = mock$([]);

    expect(
      await getWorktreeStates($, [
        { path: "/dev/worktree-1", locked: false, missing: true },
        { path: "/dev/worktree-2", locked: true, missing: true },
      ]),
    ).toEqual([
      { path: "/dev/worktree-1", removable: true, ignored: false, missing: true, locked: false },
      { path: "/dev/worktree-2", removable: true, ignored: false, missing: true, locked: true },
    ]);
  });

  it("skips worktrees whose git metadata is unreadable", async () => {
    using $ = mock$([
      {
        args: ["-C", "/dev/worktree-1", "branch", "--format", "%(upstream:track) %(HEAD)"],
        error: true,
      },
    ]);

    expect(
      await getWorktreeStates($, [{ path: "/dev/worktree-1", locked: false, missing: false }]),
    ).toEqual([]);
  });
});

describe("isDirty", () => {
  it("returns true when the worktree has changes", async () => {
    using $ = mock$([{
      args: ["-C", "/dev/worktree-1", "--no-optional-locks", "status", "--porcelain"],
      output: " M file.txt",
    }]);
    expect(await isDirty($, "/dev/worktree-1")).toBe(true);
  });

  it("returns false when the worktree is clean", async () => {
    using $ = mock$([["-C", "/dev/worktree-1", "--no-optional-locks", "status", "--porcelain"]]);
    expect(await isDirty($, "/dev/worktree-1")).toBe(false);
  });

  it("returns true when git status fails", async () => {
    using $ = mock$([{
      args: ["-C", "/dev/worktree-1", "--no-optional-locks", "status", "--porcelain"],
      error: true,
    }]);
    expect(await isDirty($, "/dev/worktree-1")).toBe(true);
  });
});

describe("getBranches", () => {
  it("returns every branch with its removable and ignored state", async () => {
    using $ = mock$([{
      args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"],
      output: "deleted-upstream-backup orphaned-backup2 unmerged",
    }, {
      args: ["-C", dir, "branch", "--format", "%(HEAD)%(refname:short) %(upstream:track)"],
      output: `*main
 deleted-upstream [gone]
 deleted-upstream-backup
 deleted-upstream-backup-branch
 deleted-upstream-backup2
 deleted-upstream-2 [gone]
 main-backup
 main-backup2
 orphaned-backup
 orphaned-backup-branch
 orphaned-backup2
 unmerged
`,
    }]);

    expect(await getBranches($, dir)).toEqual([
      { name: "deleted-upstream", removable: true, ignored: false },
      { name: "deleted-upstream-backup", removable: true, ignored: true },
      { name: "deleted-upstream-backup-branch", removable: false, ignored: false },
      { name: "deleted-upstream-backup2", removable: true, ignored: false },
      { name: "deleted-upstream-2", removable: true, ignored: false },
      { name: "main-backup", removable: false, ignored: false },
      { name: "main-backup2", removable: false, ignored: false },
      { name: "orphaned-backup", removable: true, ignored: false },
      { name: "orphaned-backup-branch", removable: false, ignored: false },
      { name: "orphaned-backup2", removable: true, ignored: true },
      { name: "unmerged", removable: false, ignored: false },
    ]);
  });

  it("keeps the checked out branch only when it is removable", async () => {
    using $ = mock$([
      { args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"], error: true },
      {
        args: ["-C", dir, "branch", "--format", "%(HEAD)%(refname:short) %(upstream:track)"],
        output: " main \n*feature [gone]\n",
      },
    ]);

    expect(await getBranches($, dir)).toEqual([
      { name: "main", removable: false, ignored: false },
      { name: "feature", removable: true, ignored: false },
    ]);
  });

  it("strips ahead and behind tracking info from branch names", async () => {
    using $ = mock$([
      { args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"], error: true },
      {
        args: ["-C", dir, "branch", "--format", "%(HEAD)%(refname:short) %(upstream:track)"],
        output: "*main \n staging [behind 1364]\n ahead [ahead 2]\n both [ahead 1, behind 2]\n",
      },
    ]);

    expect(await getBranches($, dir)).toEqual([
      { name: "staging", removable: false, ignored: false },
      { name: "ahead", removable: false, ignored: false },
      { name: "both", removable: false, ignored: false },
    ]);
  });
});

describe("getIgnoredBranches", () => {
  it("parses the git config", async () => {
    using $ = mock$([
      {
        args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"],
        output: "branch-1 branch-3",
      },
    ]);

    expect(await getIgnoredBranches($, dir)).toEqual(["branch-1", "branch-3"]);
  });

  it("handles missing config", async () => {
    using $ = mock$([
      { args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"], error: true },
    ]);

    expect(await getIgnoredBranches($, dir)).toEqual([]);
  });

  it("handles blank", async () => {
    using $ = mock$([
      ["-C", dir, "config", "get", "cleanup.ignoredBranches"],
    ]);

    expect(await getIgnoredBranches($, dir)).toEqual([]);
  });
});

describe("setIgnoredBranches", () => {
  it("parses the git config", async () => {
    using $ = mock$([
      ["-C", dir, "config", "set", "cleanup.ignoredBranches", "branch-1 branch-2"],
    ]);

    await setIgnoredBranches($, dir, ["branch-1", "branch-2"]);
  });
});

describe("deleteBranches", () => {
  it("detaches worktrees and deletes the branches", async () => {
    using $ = mock$([
      { args: ["-C", dir, "worktree", "list", "--porcelain"], output: worktreeListOutput },
      ["-C", "/dev/worktree-1", "switch", "--detach"],
      ["-C", dir, "branch", "-D", "worktree-1", "worktree-3"],
    ]);

    await deleteBranches($, dir, ["worktree-1", "worktree-3"]);
  });

  it("does nothing when there are no branches to delete", async () => {
    using $ = mock$([]);

    await deleteBranches($, dir, []);
  });
});

describe("getBranchWorktrees", () => {
  it("returns a map of worktree paths and their branches, filtering out detached worktrees", async () => {
    using $ = mock$([
      { args: ["-C", dir, "worktree", "list", "--porcelain"], output: worktreeListOutput },
    ]);

    expect(await getBranchWorktrees($, dir)).toEqual(
      new Map([
        ["main", "/dev/project"],
        ["worktree-1", "/dev/worktree-1"],
        ["worktree-2", "/dev/worktree-2"],
        ["worktree-4", "/dev/worktree-4"],
        ["worktree-5", "/dev/worktree-5"],
      ]),
    );
  });
});
