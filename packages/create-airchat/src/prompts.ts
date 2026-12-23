import * as readline from 'node:readline/promises';
import { Writable } from 'node:stream';

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

/** The wizard's questions. Needs a terminal; the caller checks for one. */
export class Prompts {
  private muted = false;
  private done = false;
  private readonly rl: readline.Interface;

  constructor() {
    // readline echoes what is typed by writing to its output, so output that
    // can be switched off is how an answer stays off the screen.
    const output = new Writable({
      write: (chunk, _encoding, callback) => {
        if (!this.muted) process.stdout.write(chunk);
        callback();
      },
    });
    this.rl = readline.createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    // Ctrl-C and Ctrl-D: a question left waiting would otherwise end the
    // process silently, as if setup had finished.
    this.rl.on('SIGINT', () => this.cancel(130));
    this.rl.on('close', () => { if (!this.done) this.cancel(1); });
  }

  private cancel(code: number): never {
    console.log('\n\n  Setup stopped. Run "npx airchat" to start again.\n');
    process.exit(code);
  }

  close(): void {
    this.done = true;
    this.rl.close();
  }

  async ask(question: string, defaultVal?: string): Promise<string> {
    const suffix = defaultVal ? ` ${DIM}(${defaultVal})${RESET}` : '';
    return (await this.rl.question(`  ${question}${suffix}: `)).trim() || defaultVal || '';
  }

  /** Ask until `check` returns null; it returns what is wrong otherwise. */
  async askValid(question: string, check: (answer: string) => string | null, defaultVal?: string): Promise<string> {
    for (;;) {
      const answer = await this.ask(question, defaultVal);
      const problem = check(answer);
      if (problem === null) return answer;
      console.log(`  ${YELLOW}!${RESET} ${problem}`);
    }
  }

  /** The answer is neither shown nor kept in any history. */
  async askSecret(question: string): Promise<string> {
    process.stdout.write(`  ${question} ${DIM}(not shown)${RESET}: `);
    this.muted = true;
    try {
      return (await this.rl.question('')).trim();
    } finally {
      this.muted = false;
      process.stdout.write('\n');
    }
  }

  /** Enter takes `defaultKey`; without one, a choice has to be made. */
  async askChoice(question: string, choices: { key: string; label: string }[], defaultKey?: string): Promise<string> {
    console.log(`  ${question}`);
    choices.forEach((c, i) => console.log(`    ${BOLD}${i + 1}${RESET}) ${c.label}`));
    const def = choices.findIndex((c) => c.key === defaultKey);
    const answer = await this.askValid(
      `Choice (1-${choices.length})`,
      (a) => (/^\d+$/.test(a) && Number(a) >= 1 && Number(a) <= choices.length ? null : `Type a number from 1 to ${choices.length}.`),
      def >= 0 ? String(def + 1) : undefined,
    );
    return choices[Number(answer) - 1].key;
  }

  async askYesNo(question: string, defaultYes = true): Promise<boolean> {
    const answer = (await this.rl.question(`  ${question} (${defaultYes ? 'Y/n' : 'y/N'}): `)).trim().toLowerCase();
    return answer === '' ? defaultYes : answer === 'y' || answer === 'yes';
  }
}
