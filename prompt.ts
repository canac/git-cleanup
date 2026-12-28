import { isCancel } from "@clack/prompts";
import { type Choice, MultiSelect, type MultiSelectParams } from "./multi_select.ts";

/** Thrown when the user cancels a prompt with ctrl+c or escape */
export class PromptCancelled extends Error {
  constructor() {
    super("Prompt cancelled");
  }
}

/** The interactive pieces, kept on an object so tests can stub them */
export const ui = {
  /** Show a multi-select prompt and resolve to the indexes of the checked choices */
  multiSelect: async (params: MultiSelectParams): Promise<number[]> => {
    const result = await new MultiSelect(params).prompt();
    if (isCancel(result)) {
      throw new PromptCancelled();
    }
    return result ?? [];
  },
};

export type PromptOption = Omit<Choice, "label">;

interface PromptResult<Option extends PromptOption> {
  /** Options that were selected */
  selected: Option[];

  /** Options that were not selected */
  unselected: Option[];

  /** Options that started out selected but were deselected by the user */
  deselected: Option[];
}

/**
 * Prompt the user to select some options. Return the selected, unselected, and deselected options.
 * Extra options are hidden until the user presses ctrl+a. `getOptionText` is called on every
 * redraw, so the text can change while the prompt is open.
 */
export const prompt = async <Option extends PromptOption>(
  message: string,
  empty: string,
  options: Option[],
  getOptionText: (option: Option) => string,
): Promise<PromptResult<Option>> => {
  const selectedIndexes = new Set(
    options.length === 0 ? [] : await ui.multiSelect({
      message,
      empty,
      choices: options.map((option) => ({
        label: () => getOptionText(option),
        selected: option.selected,
        extra: option.extra,
        warning: option.warning,
      })),
    }),
  );

  return {
    selected: options.filter((_option, index) => selectedIndexes.has(index)),
    unselected: options.filter((_option, index) => !selectedIndexes.has(index)),
    deselected: options.filter((option, index) =>
      !selectedIndexes.has(index) && option.selected === true && !option.extra
    ),
  };
};
