import { expect } from "@std/expect";
import { describe, it } from "@std/testing/bdd";
import { returnsNext, stub } from "@std/testing/mock";
import { NotInteractive, prompt, type PromptOption, ui } from "./prompt.ts";

interface Option extends PromptOption {
  text: string;
}

const getText = (option: Option) => option.text;

describe("ui.multiSelect", () => {
  for (const [name, stream] of [["stdin", Deno.stdin], ["stdout", Deno.stdout]] as const) {
    it(`refuses to prompt when ${name} is not a terminal`, async () => {
      using _stdin = stub(Deno.stdin, "isTerminal", () => stream !== Deno.stdin);
      using _stdout = stub(Deno.stdout, "isTerminal", () => stream !== Deno.stdout);
      await expect(ui.multiSelect({ message: "Pick", empty: "None.", choices: [] })).rejects
        .toThrow(NotInteractive);
    });
  }
});

describe("prompt", () => {
  it("returns selected, unselected, and deselected options", async () => {
    const options: Option[] = [
      { text: "Option 1", selected: true, extra: false },
      { text: "Option 2", selected: true, extra: false },
      { text: "Option 3", selected: false, extra: false },
      { text: "Option 4", selected: false, extra: false },
    ];

    using _multiSelect = stub(ui, "multiSelect", returnsNext([Promise.resolve([0, 3])]));

    expect(await prompt("Select options", "None.", options, getText)).toEqual({
      selected: [options[0], options[3]],
      unselected: [options[1], options[2]],
      deselected: [options[1]],
    });
  });

  it("never reports extra options as deselected", async () => {
    const options: Option[] = [{ text: "Extra", selected: true, extra: true }];

    using _multiSelect = stub(ui, "multiSelect", returnsNext([Promise.resolve([])]));

    expect(await prompt("Select options", "None.", options, getText)).toEqual({
      selected: [],
      unselected: [options[0]],
      deselected: [],
    });
  });

  it("returns empty arrays when no options are provided", async () => {
    using multiSelect = stub(ui, "multiSelect");

    expect(await prompt("Select options", "None.", [], getText)).toEqual({
      selected: [],
      unselected: [],
      deselected: [],
    });
    expect(multiSelect.calls.length).toBe(0);
  });

  it("passes live option text and extra state to the prompt", async () => {
    const options: Option[] = [
      { text: "Option 1", selected: false, extra: false },
      { text: "Option 2", selected: false, extra: true },
    ];

    using multiSelect = stub(ui, "multiSelect", returnsNext([Promise.resolve([0])]));
    await prompt("Select options", "None.", options, (option) => option.text.toUpperCase());

    const choices = multiSelect.calls[0]?.args[0].choices ?? [];
    expect(choices.map((choice) => [choice.label(), choice.extra])).toEqual([
      ["OPTION 1", false],
      ["OPTION 2", true],
    ]);
    options[0]!.text = "Changed";
    expect(choices[0]?.label()).toBe("CHANGED");
  });
});
