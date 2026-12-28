import { type $Type, build$, CommandBuilder } from "@david/dax";
import { equal } from "@std/assert";
import { expect } from "@std/expect";
import { describe, it } from "@std/testing/bdd";
import { stub } from "@std/testing/mock";
import { join } from "@std/path";
import {
  compareStates,
  deleteBranches,
  deleteWorktrees,
  getBranches,
  getBranchWorktrees,
  getIgnoredBranches,
  getWorktreeAge,
  getWorktrees,
  getWorktreeStates,
  ignoreWorktrees,
  isDirty,
  setIgnoredBranches,
  type WorktreeState,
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
        { path: "/dev/worktree-1", detached: false, locked: false, missing: false },
        { path: "/dev/worktree-2", detached: false, locked: false, missing: false },
        { path: "/dev/worktree-3", detached: true, locked: false, missing: false },
        { path: "/dev/worktree-4", detached: false, locked: true, missing: false },
        { path: "/dev/worktree-5", detached: false, locked: false, missing: true },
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

const day = 86_400_000;

/** Stub the creation time of worktrees' .git files, given each worktree's age in days */
const stubAges = (ages: Record<string, number>) => {
  const files = new Map(
    Object.entries(ages).map((
      [path, age],
    ) => [join(path, ".git"), new Date(Date.now() - age * day)]),
  );
  return stub(Deno, "stat", (path) => {
    const birthtime = files.get(path.toString());
    return birthtime
      ? Promise.resolve({ birthtime, mtime: new Date() } as Deno.FileInfo)
      : Promise.reject(new Deno.errors.NotFound());
  });
};

describe("getWorktreeAge", () => {
  it("returns the days since the worktree was created", async () => {
    using _stat = stubAges({ "/dev/worktree-1": 12.5 });
    expect(await getWorktreeAge("/dev/worktree-1")).toBe(12);
  });

  it("falls back to the modified time", async () => {
    using _stat = stub(Deno, "stat", () =>
      Promise.resolve(
        { birthtime: null, mtime: new Date(Date.now() - 5 * day) } as Deno.FileInfo,
      ));
    expect(await getWorktreeAge("/dev/worktree-1")).toBe(5);
  });

  it("returns null when the .git file cannot be read", async () => {
    using _stat = stubAges({});
    expect(await getWorktreeAge("/dev/worktree-1")).toBeNull();
  });
});

describe("compareStates", () => {
  it("sorts removable, then suggested from oldest to newest, then the rest", () => {
    const state = (path: string, overrides: Partial<WorktreeState>): WorktreeState => ({
      path,
      detached: false,
      locked: false,
      missing: false,
      removable: false,
      ignored: false,
      operation: null,
      suggested: false,
      age: null,
      ...overrides,
    });
    const sorted = [
      state("hidden-new", { age: 1 }),
      state("suggested-unknown", { suggested: true }),
      state("suggested-new", { suggested: true, age: 5 }),
      state("removable-1", { removable: true }),
      state("hidden-old", { age: 200 }),
      state("suggested-old", { suggested: true, age: 100 }),
      state("removable-2", { removable: true }),
    ].toSorted(compareStates);

    expect(sorted.map(({ path }) => path)).toEqual([
      "removable-1",
      "removable-2",
      "suggested-old",
      "suggested-new",
      "suggested-unknown",
      "hidden-new",
      "hidden-old",
    ]);
  });
});

describe("getWorktreeStates", () => {
  it("suggests unlocked worktrees that are old or detached", async () => {
    using _stat = stubAges({
      "/dev/old": 91,
      "/dev/recent": 90,
      "/dev/detached": 1,
      "/dev/old-locked": 91,
      "/dev/detached-locked": 1,
      "/dev/old-gone": 91,
    });
    const branch = (path: string, output = " *") => ({
      args: ["-C", path, "branch", "--format", "%(upstream:track) %(HEAD)"],
      output,
    });
    const gitDir = (path: string) => ({
      args: ["-C", path, "rev-parse", "--absolute-git-dir"],
      output: `${path}-git`,
    });
    using $ = mock$([
      branch("/dev/old"),
      branch("/dev/recent"),
      branch("/dev/detached"),
      branch("/dev/old-locked"),
      branch("/dev/detached-locked"),
      branch("/dev/old-gone", "[gone] *"),
      gitDir("/dev/detached"),
      gitDir("/dev/detached-locked"),
      ["-C", "/dev/old-gone", "config", "get", "--worktree", "cleanup.ignore"],
    ]);

    const states = await getWorktreeStates($, [
      { path: "/dev/old", detached: false, locked: false, missing: false },
      { path: "/dev/recent", detached: false, locked: false, missing: false },
      { path: "/dev/detached", detached: true, locked: false, missing: false },
      { path: "/dev/old-locked", detached: false, locked: true, missing: false },
      { path: "/dev/detached-locked", detached: true, locked: true, missing: false },
      { path: "/dev/old-gone", detached: false, locked: false, missing: false },
    ]);
    expect(states.map(({ path, removable, suggested }) => [path, removable, suggested])).toEqual([
      ["/dev/old", false, true],
      ["/dev/recent", false, false],
      ["/dev/detached", false, true],
      ["/dev/old-locked", false, false],
      ["/dev/detached-locked", false, false],
      ["/dev/old-gone", true, false],
    ]);
  });

  for (
    const [file, operation] of [
      ["rebase-merge", "rebasing"],
      ["rebase-apply", "rebasing"],
      ["BISECT_LOG", "bisecting"],
    ] as const
  ) {
    it(`does not suggest a worktree with ${file}`, async () => {
      using _stat = stub(
        Deno,
        "stat",
        (path) =>
          path === `/dev/git-dir/${file}`
            ? Promise.resolve({} as Deno.FileInfo)
            : Promise.reject(new Deno.errors.NotFound()),
      );
      using $ = mock$([
        {
          args: ["-C", "/dev/worktree-1", "branch", "--format", "%(upstream:track) %(HEAD)"],
          output: " *",
        },
        {
          args: ["-C", "/dev/worktree-1", "rev-parse", "--absolute-git-dir"],
          output: "/dev/git-dir",
        },
      ]);
      expect(
        await getWorktreeStates($, [
          { path: "/dev/worktree-1", detached: true, locked: false, missing: false },
        ]),
      ).toMatchObject([{ operation, suggested: false }]);
    });
  }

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
        { path: "/dev/worktree-1", detached: false, locked: false, missing: false },
        { path: "/dev/worktree-2", detached: false, locked: false, missing: false },
        { path: "/dev/worktree-3", detached: false, locked: false, missing: false },
      ]),
    )
      .toEqual([
        {
          path: "/dev/worktree-1",
          removable: true,
          ignored: true,
          missing: false,
          locked: false,
          detached: false,
          operation: null,
          suggested: false,
          age: null,
        },
        {
          path: "/dev/worktree-2",
          removable: true,
          ignored: false,
          missing: false,
          locked: false,
          detached: false,
          operation: null,
          suggested: false,
          age: null,
        },
        {
          path: "/dev/worktree-3",
          removable: false,
          ignored: false,
          missing: false,
          locked: false,
          detached: false,
          operation: null,
          suggested: false,
          age: null,
        },
      ]);
  });

  it("treats missing worktrees as removable", async () => {
    using $ = mock$([]);

    expect(
      await getWorktreeStates($, [
        { path: "/dev/worktree-1", detached: false, locked: false, missing: true },
        { path: "/dev/worktree-2", detached: false, locked: true, missing: true },
      ]),
    ).toEqual([
      {
        path: "/dev/worktree-1",
        removable: true,
        ignored: false,
        missing: true,
        locked: false,
        detached: false,
        operation: null,
        suggested: false,
        age: null,
      },
      {
        path: "/dev/worktree-2",
        removable: true,
        ignored: false,
        missing: true,
        locked: true,
        detached: false,
        operation: null,
        suggested: false,
        age: null,
      },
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
      await getWorktreeStates($, [{
        path: "/dev/worktree-1",
        detached: false,
        locked: false,
        missing: false,
      }]),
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

interface MockBranch {
  head?: true;
  /** Days since the branch's last commit */
  age?: number;
  /** Whether the branch is checked out in a worktree */
  used?: true;
  track?: string;
}

/** Mock the calls that `getBranches` always makes, before it counts unpushed commits */
const branchCalls = (
  branches: Record<string, MockBranch>,
  { ignored, defaultRef }: { ignored?: string; defaultRef?: string } = {},
): ExpectedCall[] => [
  {
    args: ["-C", dir, "config", "get", "cleanup.ignoredBranches"],
    ...(ignored ? { output: ignored } : { error: true }),
  },
  {
    args: ["-C", dir, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    ...(defaultRef ? { output: defaultRef } : { error: true }),
  },
  {
    args: ["-C", dir, "worktree", "list", "--porcelain"],
    output:
      `worktree ${dir}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/main\n`,
  },
  {
    args: [
      "-C",
      dir,
      "branch",
      "--format",
      "%(HEAD)%(refname:short) %(committerdate:unix) %(if)%(worktreepath)%(then)used%(end) %(upstream:track)",
    ],
    output: Object.entries(branches).map(([name, { head, age = 0, used, track = "" }]) => {
      const date = Math.floor(Date.now() / 1000) - age * 86_400;
      return `${head ? "*" : " "}${name} ${date} ${head || used ? "used" : ""} ${track}\n`;
    }).join(""),
  },
  { args: ["-C", dir, "rev-parse", "--absolute-git-dir"], output: "/dev/project/.git" },
];

const unpushedCall = (branch: string, count: number): ExpectedCall => ({
  args: ["-C", dir, "rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"],
  output: `${count}\n`,
});

describe("getBranches", () => {
  it("returns every branch with its removable and ignored state", async () => {
    using $ = mock$(branchCalls({
      "main": { head: true },
      "deleted-upstream": { track: "[gone]" },
      "deleted-upstream-backup": {},
      "deleted-upstream-backup-branch": {},
      "deleted-upstream-backup2": {},
      "deleted-upstream-2": { track: "[gone]" },
      "main-backup": {},
      "main-backup2": {},
      "orphaned-backup": {},
      "orphaned-backup-branch": {},
      "orphaned-backup2": {},
      "unmerged": {},
    }, { ignored: "deleted-upstream-backup orphaned-backup2 unmerged" }));

    expect(await getBranches($, dir)).toMatchObject([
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
    using $ = mock$(branchCalls({ main: {}, feature: { head: true, track: "[gone]" } }));

    expect(await getBranches($, dir)).toMatchObject([
      { name: "main", removable: false, ignored: false },
      { name: "feature", removable: true, ignored: false },
    ]);
  });

  it("strips ahead and behind tracking info from branch names", async () => {
    using $ = mock$(branchCalls({
      main: { head: true },
      staging: { track: "[behind 1364]" },
      ahead: { track: "[ahead 2]" },
      both: { track: "[ahead 1, behind 2]" },
    }));

    expect(await getBranches($, dir)).toMatchObject([
      { name: "staging", removable: false, ignored: false },
      { name: "ahead", removable: false, ignored: false },
      { name: "both", removable: false, ignored: false },
    ]);
  });

  it("suggests old branches that are not removable or checked out", async () => {
    using $ = mock$([
      ...branchCalls({
        current: { head: true, age: 91 },
        old: { age: 91 },
        recent: { age: 90 },
        "old-used": { age: 91, used: true },
        "old-gone": { age: 91, track: "[gone]" },
      }),
      unpushedCall("old", 3),
    ]);

    expect(await getBranches($, dir)).toEqual([
      { name: "old", removable: false, ignored: false, suggested: true, age: 91, unpushed: 3 },
      { name: "recent", removable: false, ignored: false, suggested: false, age: 90, unpushed: 0 },
      {
        name: "old-used",
        removable: false,
        ignored: false,
        suggested: false,
        age: 91,
        unpushed: 0,
      },
      { name: "old-gone", removable: true, ignored: false, suggested: false, age: 91, unpushed: 0 },
    ]);
  });

  it("does not suggest the default branch", async () => {
    using $ = mock$([
      ...branchCalls(
        { trunk: { age: 91 }, main: { age: 91 } },
        { defaultRef: "refs/remotes/origin/trunk" },
      ),
      unpushedCall("main", 0),
    ]);

    expect(await getBranches($, dir)).toMatchObject([
      { name: "trunk", suggested: false },
      { name: "main", suggested: true },
    ]);
  });

  it("does not suggest main when the default branch is unknown", async () => {
    using $ = mock$([
      ...branchCalls({ main: { age: 91 }, master: { age: 91 } }),
      unpushedCall("master", 0),
    ]);

    expect(await getBranches($, dir)).toMatchObject([
      { name: "main", suggested: false },
      { name: "master", suggested: true },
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
