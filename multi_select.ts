import { Prompt } from "@clack/core";
import {
  limitOptions,
  S_CHECKBOX_ACTIVE,
  S_CHECKBOX_INACTIVE,
  S_CHECKBOX_SELECTED,
  symbol,
} from "@clack/prompts";
import { bold, cyan, dim, green, strikethrough, yellow } from "@std/fmt/colors";
import type { Readable, Writable } from "node:stream";

const INDENT = "   ";

export interface Choice {
  /** The text to show, read again on every redraw so it can change while the prompt is open */
  label: () => string;
  /** Whether the choice starts out checked */
  selected: boolean;
  /** Whether the choice stays hidden until ctrl+a shows all choices */
  extra: boolean;
  /**
   * Settles once the label is final, to whether the user must see the label before a checked
   * choice can be submitted
   */
  warning?: Promise<boolean>;
}

export interface MultiSelectParams {
  message: string;
  /** Shown in place of the list when no choices are visible */
  empty: string;
  choices: Choice[];
  input?: Readable;
  output?: Writable;
}

/**
 * Multi-select prompt where ctrl+a shows and hides the extra choices. Its value is the indexes of
 * the checked choices.
 */
export class MultiSelect extends Prompt<number[]> {
  readonly #choices: Choice[];
  readonly #checked: Set<number>;
  /** Settled warnings by choice index */
  readonly #warnings = new Map<number, boolean>();
  #showAll = false;
  /** Index into the visible choices */
  #cursor = 0;
  #note = "";
  /** Bumped on every key press so a pending submit can tell that the user did something else */
  #keyPresses = 0;

  constructor(params: MultiSelectParams) {
    super({
      input: params.input,
      output: params.output,
      render(this: MultiSelect) {
        return this.#frame(params);
      },
    }, false);
    this.#choices = params.choices;
    this.#checked = new Set(
      params.choices.flatMap((choice, index) => choice.selected && !choice.extra ? [index] : []),
    );
    this.#syncValue();

    params.choices.forEach((choice, index) => {
      choice.warning?.then((warning) => {
        this.#warnings.set(index, warning);
        this.#redraw();
      });
    });

    this.on("key", (_char, key) => {
      this.#keyPresses++;
      if (key.name !== "return") {
        this.#note = "";
      }
      if (key.ctrl && key.name === "a") {
        this.#toggleShowAll();
      }
      // Readline closes itself on ctrl+d, so the prompt would never get another key
      if (key.ctrl && key.name === "d") {
        this.state = "cancel";
      }
    });
    this.on("cursor", (action) => {
      const visible = this.#visible();
      if (action === "up" && visible.length > 0) {
        this.#cursor = (this.#cursor - 1 + visible.length) % visible.length;
      } else if (action === "down" && visible.length > 0) {
        this.#cursor = (this.#cursor + 1) % visible.length;
      } else if (action === "space") {
        const index = visible[this.#cursor];
        if (index !== undefined) {
          this.#checked.has(index) ? this.#checked.delete(index) : this.#checked.add(index);
          this.#syncValue();
        }
      }
    });
  }

  /** Indexes of the choices that are currently visible */
  #visible(): number[] {
    return this.#choices.flatMap((choice, index) => this.#showAll || !choice.extra ? [index] : []);
  }

  #syncValue(): void {
    this._setValue([...this.#checked].toSorted((a, b) => a - b));
  }

  #toggleShowAll(): void {
    const current = this.#visible()[this.#cursor];
    this.#showAll = !this.#showAll;
    if (!this.#showAll) {
      // Hidden choices are never submitted
      this.#choices.forEach((choice, index) => choice.extra && this.#checked.delete(index));
      this.#syncValue();
    }

    // Keep the cursor on the same choice, or the nearest visible one before it
    const visible = this.#visible();
    const position = visible.findLastIndex((index) => current === undefined || index <= current);
    this.#cursor = Math.max(position, 0);
  }

  /** Checked choices whose warning has not settled yet */
  #pendingWarnings(): Promise<boolean>[] {
    return [...this.#checked].flatMap((index) => {
      const warning = this.#choices[index]?.warning;
      return warning && !this.#warnings.has(index) ? [warning] : [];
    });
  }

  protected override _shouldSubmit(): boolean {
    const pending = this.#pendingWarnings();
    if (pending.length === 0) {
      return true;
    }

    this.#note = "Waiting for status…";
    const keyPresses = this.#keyPresses;
    Promise.all(pending).then((warnings) => {
      // Any later key press means the user is no longer waiting on this submit
      if (this.state !== "active" || this.#keyPresses !== keyPresses) {
        return;
      }
      if (warnings.some(Boolean)) {
        this.#note = "Check the warnings above, then press enter to confirm";
        this.#redraw();
        return;
      }
      this.state = "submit";
      this.emit("finalize");
      this.#redraw();
      this.close();
    });
    return false;
  }

  /** Redraw outside of a key press, which clack does not support publicly */
  #redraw(): void {
    if (this.state === "active" || this.state === "submit") {
      // @ts-expect-error: render is private in @clack/core, which is pinned to an exact version
      this.render();
    }
  }

  #label(index: number, active: boolean): string {
    const choice = this.#choices[index];
    if (!choice) {
      return "";
    }
    const checked = this.#checked.has(index);
    const box = checked
      ? green(S_CHECKBOX_SELECTED)
      : active
      ? cyan(S_CHECKBOX_ACTIVE)
      : dim(S_CHECKBOX_INACTIVE);
    const label = active
      ? bold(choice.label())
      : choice.extra
      ? dim(choice.label())
      : choice.label();
    return `${box} ${label}`;
  }

  #frame({ message, empty, output }: MultiSelectParams): string {
    const header = `\n${symbol(this.state)}  ${message}\n`;
    const checked = this.#visible().filter((index) => this.#checked.has(index));

    if (this.state === "submit" || this.state === "cancel") {
      const labels = checked.map((index) => this.#choices[index]?.label() ?? "");
      const summary = this.state === "submit"
        ? dim(labels.join(", ") || "none")
        : strikethrough(dim(labels.join(", ")));
      return `${header}${INDENT}${summary}`;
    }

    const visible = this.#visible();
    const hint = this.#showAll ? "ctrl+a show fewer" : "ctrl+a show all";
    const footer = [
      ...(this.#note ? [`${INDENT}${yellow(this.#note)}`] : []),
      `${INDENT}${dim(`↑/↓ to navigate · space: select · enter: confirm · ${hint}`)}`,
    ];

    const lines = visible.length === 0
      ? [dim(`${empty} ctrl+a to show all, enter to skip.`)]
      : limitOptions({
        output,
        options: visible,
        cursor: this.#cursor,
        columnPadding: INDENT.length,
        rowPadding: header.split("\n").length + footer.length,
        style: (index, active) => this.#label(index, active),
      });
    return `${header}${lines.map((line) => `${INDENT}${line}`).join("\n")}\n${footer.join("\n")}\n`;
  }
}
