// Interactive prompts for the wizard (M8). Only node:readline —
// no new dependencies. Secrets are read with echo disabled (raw
// mode on a TTY) so a token typed at the keyboard never shows on
// screen; on a non-TTY the read falls back to a normal line read.
// The wizard never drives this module directly in tests: it takes a
// `Prompter`, and tests supply a StaticPrompter with canned answers.

import { createInterface, type Interface } from "node:readline";

export interface Prompter {
  /** Asks a question; returns the trimmed answer, or the default when
   *  the user just hits Enter. */
  ask(question: string, defaultValue?: string): Promise<string>;
  /** Asks for a secret value (input hidden on a TTY). */
  askSecret(question: string): Promise<string>;
  /** Yes/no question; returns the default on empty input. */
  confirm(question: string, defaultValue?: boolean): Promise<boolean>;
  /** Pick one of the options (by number); returns the chosen value. */
  choice(question: string, options: { value: string; label: string }[]): Promise<string>;
}

export class ReadlinePrompter implements Prompter {
  private rl: Interface;

  constructor() {
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
  }

  close(): void {
    this.rl.close();
  }

  ask(question: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
    return new Promise((resolve) => {
      this.rl.question(`${question}${suffix}: `, (answer) => {
        const trimmed = answer.trim();
        resolve(trimmed === "" && defaultValue !== undefined ? defaultValue : trimmed);
      });
    });
  }

  askSecret(question: string): Promise<string> {
    // Hidden input only works on a real terminal; otherwise read a
    // normal line (piped input, CI, tests).
    if (!process.stdin.isTTY) {
      return this.ask(`${question} (input will be visible)`);
    }
    return new Promise((resolve) => {
      const stdin = process.stdin;
      const stdout = process.stdout;
      // Pause + mute the readline interface for the raw read
      // (2026-12-24 audit): left live, it echoes every keypress to
      // stdout and the "hidden" secret lands on screen/scrollback.
      const rlInternal = this.rl as unknown as {
        _writeToOutput?: (s: string) => void;
      };
      const originalWrite = rlInternal._writeToOutput;
      this.rl.pause();
      if (originalWrite) rlInternal._writeToOutput = () => {};
      const restore = (): void => {
        if (originalWrite) rlInternal._writeToOutput = originalWrite;
        this.rl.resume();
      };
      stdout.write(`${question}: `);
      let value = "";
      const onData = (chunk: Buffer): void => {
        for (const byte of chunk) {
          if (byte === 0x0d || byte === 0x0a) {
            // Enter: stop, restore the terminal, resolve.
            stdin.setRawMode(false);
            stdin.removeListener("data", onData);
            stdout.write("\n");
            restore();
            resolve(value);
            return;
          }
          if (byte === 0x03) {
            // Ctrl-C.
            stdin.setRawMode(false);
            restore();
            process.exit(130);
          }
          if (byte === 0x7f) {
            // Backspace.
            value = value.slice(0, -1);
            continue;
          }
          value += String.fromCharCode(byte);
        }
      };
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
    });
  }

  async confirm(question: string, defaultValue = true): Promise<boolean> {
    const hint = defaultValue ? "Y/n" : "y/N";
    const answer = (await this.ask(`${question} (${hint})`)).toLowerCase();
    if (answer === "") return defaultValue;
    return answer === "y" || answer === "yes";
  }

  async choice(
    question: string,
    options: { value: string; label: string }[],
  ): Promise<string> {
    const lines = options.map((o, i) => `  ${i + 1}. ${o.label}`).join("\n");
    const answer = await this.ask(`${question}\n${lines}\n选择 (1-${options.length})`, "1");
    const n = Number.parseInt(answer, 10);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      return (options[n - 1] as { value: string }).value;
    }
    return options[0]?.value ?? "";
  }
}

/** Test / scripted prompter: answers come from a fixed list, in
 *  order, and every question is recorded for assertions. */
export class StaticPrompter implements Prompter {
  readonly asked: string[] = [];
  private readonly answers: string[];
  private index = 0;

  constructor(answers: string[]) {
    this.answers = answers;
  }

  private next(question: string): string {
    this.asked.push(question);
    const answer = this.answers[this.index] ?? "";
    this.index += 1;
    return answer;
  }

  ask(question: string, defaultValue?: string): Promise<string> {
    const answer = this.next(question).trim();
    return Promise.resolve(answer === "" && defaultValue !== undefined ? defaultValue : answer);
  }

  askSecret(question: string): Promise<string> {
    return Promise.resolve(this.next(question).trim());
  }

  async confirm(question: string, defaultValue = true): Promise<boolean> {
    const answer = this.next(question).toLowerCase().trim();
    if (answer === "") return defaultValue;
    return answer === "y" || answer === "yes";
  }

  async choice(
    question: string,
    options: { value: string; label: string }[],
  ): Promise<string> {
    const answer = this.next(question).trim();
    const n = Number.parseInt(answer, 10);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      return (options[n - 1] as { value: string }).value;
    }
    const byValue = options.find((o) => o.value === answer);
    return byValue?.value ?? options[0]?.value ?? "";
  }
}
