import { isCancel } from "@clack/prompts";
import { expect } from "@std/expect";
import { bold, stripAnsiCode } from "@std/fmt/colors";
import { describe, it } from "@std/testing/bdd";
import { PassThrough, Writable } from "node:stream";
import { type Choice, MultiSelect } from "./multi_select.ts";

const keys = {
  down: [undefined, { name: "down" }],
  space: [" ", { name: "space" }],
  enter: ["\r", { name: "return" }],
  ctrlA: ["\x01", { name: "a", ctrl: true, sequence: "\x01" }],
  ctrlD: ["\x04", { name: "d", ctrl: true, sequence: "\x04" }],
  escape: [undefined, { name: "escape", sequence: "\x1b" }],
} as const;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const choice = (text: string, overrides: Partial<Choice> = {}): Choice => ({
  label: () => text,
  selected: false,
  extra: false,
  ...overrides,
});

const start = (choices: Choice[]) => {
  const input = new PassThrough();
  let written = "";
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        written += chunk.toString();
        callback();
      },
    }),
    { columns: 100, rows: 40 },
  );
  const result = new MultiSelect({
    message: "Pick",
    empty: "Nothing here.",
    choices,
    input,
    output,
  })
    .prompt();
  let settled = false;
  result.then(() => settled = true);

  return {
    result,
    settled: () => settled,
    output: () => stripAnsiCode(written),
    rawOutput: () => written,
    press: async (...names: (keyof typeof keys)[]) => {
      for (const name of names) {
        input.emit("keypress", ...keys[name]);
        await tick();
      }
    },
  };
};

describe("MultiSelect", () => {
  it("starts with the selected non-extra choices checked", async () => {
    const prompt = start([
      choice("one", { selected: true }),
      choice("two"),
      choice("three", { selected: true }),
    ]);
    await prompt.press("enter");
    expect(await prompt.result).toEqual([0, 2]);
  });

  it("hides extra choices until ctrl+a", async () => {
    const prompt = start([choice("removable"), choice("unmerged", { extra: true })]);
    expect(prompt.output()).not.toContain("unmerged");
    expect(prompt.output()).toContain("ctrl+a show all");

    await prompt.press("ctrlA");
    expect(prompt.output()).toContain("unmerged");
    expect(prompt.output()).toContain("ctrl+a show fewer");

    await prompt.press("down", "space", "enter");
    expect(await prompt.result).toEqual([1]);
  });

  it("does not select all on ctrl+a", async () => {
    const prompt = start([choice("one"), choice("two", { extra: true })]);
    await prompt.press("ctrlA", "enter");
    expect(await prompt.result).toEqual([]);
  });

  it("unchecks extra choices when hiding them", async () => {
    const prompt = start([
      choice("removable", { selected: true }),
      choice("extra", { extra: true }),
    ]);
    await prompt.press("ctrlA", "down", "space", "ctrlA", "enter");
    expect(await prompt.result).toEqual([0]);
  });

  it("never checks extra choices at the start", async () => {
    const prompt = start([choice("extra", { extra: true, selected: true })]);
    await prompt.press("ctrlA", "enter");
    expect(await prompt.result).toEqual([]);
  });

  it("explains an empty list", async () => {
    const prompt = start([choice("extra", { extra: true })]);
    expect(prompt.output()).toContain("Nothing here. ctrl+a to show all, enter to skip.");
    await prompt.press("enter");
    expect(await prompt.result).toEqual([]);
  });

  it("redraws when a label changes without a key press", async () => {
    let text = "worktree (checking…)";
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const prompt = start([choice("", { label: () => text, warning: promise })]);
    await tick();

    text = "worktree (dirty)";
    resolve(true);
    await tick();
    expect(prompt.output()).toContain("worktree (dirty)");
    await prompt.press("enter");
  });

  it("waits for checked warnings and submits when none warn", async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const prompt = start([choice("worktree", { selected: true, warning: promise })]);
    await prompt.press("enter");
    expect(prompt.settled()).toBe(false);
    expect(prompt.output()).toContain("Waiting for status…");

    resolve(false);
    expect(await prompt.result).toEqual([0]);
  });

  it("does not submit when a checked choice turns out to warn", async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const prompt = start([choice("worktree", { selected: true, warning: promise })]);
    await prompt.press("enter");
    resolve(true);
    await tick();
    expect(prompt.settled()).toBe(false);
    expect(prompt.output()).toContain("press enter to confirm");

    await prompt.press("enter");
    expect(await prompt.result).toEqual([0]);
  });

  it("does not wait for unchecked choices", async () => {
    const prompt = start([choice("worktree", { warning: new Promise(() => {}) })]);
    await prompt.press("enter");
    expect(await prompt.result).toEqual([]);
  });

  it("does not submit after waiting if another key was pressed", async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const prompt = start([choice("a", { selected: true, warning: promise }), choice("b")]);
    await prompt.press("enter", "down");
    resolve(false);
    await tick();
    expect(prompt.settled()).toBe(false);

    await prompt.press("enter");
    expect(await prompt.result).toEqual([0]);
  });

  it("bolds the row under the cursor", async () => {
    const prompt = start([choice("one", { selected: true }), choice("two", { selected: true })]);
    expect(prompt.rawOutput()).toContain(bold("one"));
    await prompt.press("down");
    expect(prompt.rawOutput()).toContain(bold("two"));
    await prompt.press("enter");
  });

  it("cancels on ctrl+d", async () => {
    const prompt = start([choice("one", { selected: true })]);
    await prompt.press("ctrlD");
    expect(prompt.settled()).toBe(true);
    expect(isCancel(await prompt.result)).toBe(true);
  });

  it("cancels on escape", async () => {
    const prompt = start([choice("one", { selected: true })]);
    await prompt.press("escape");
    expect(isCancel(await prompt.result)).toBe(true);
  });
});
