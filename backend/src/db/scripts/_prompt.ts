import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

/**
 * The terminal side of every command that asks for a credential.
 *
 * Two things have to be true of a prompt that asks for a password: what the operator types
 * must not stay on the screen, and the characters must not reach a log, a capture or a
 * transcript afterwards. The first is this file's job; the second is the CLI's, which never
 * puts the password anywhere it prints.
 *
 * The interface takes its streams as arguments rather than reaching for `process.stdin`, so
 * that the masking is something a test can drive - a fake pair of streams with `isTTY` set
 * shows exactly which bytes reach the screen - rather than something the runbook asserts.
 */

const BULLET = '•';

/**
 * Whether one keystroke is the terminal's own traffic rather than text the operator typed:
 * everything below space, plus DEL.
 *
 * A comparison per character, not a regex over the chunk. The first cut of this was
 * `/[\x00-\x1f\x7f]/gu`, and a global regex keeps `lastIndex` between `test()` calls even across
 * different strings, so the password typed after one control character came back partly echoed.
 */
function isTerminalTraffic(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

/** A terminal escape sequence, which is the screen's own traffic rather than typed text. */
const ESCAPE = '\x1b';

/** The erase readline writes for a backspace. */
const BACKSPACE = '\x08';

/**
 * What a hidden field echoes for bytes readline would otherwise write straight back out.
 *
 * Readline sends the typed character, the cursor movement it uses to redraw and the newline
 * that ends the line through one path, so they have to be told apart: an escape sequence or a
 * backspace left intact keeps the prompt usable, and every printable character the operator
 * typed becomes a bullet. This is not a defence against somebody standing behind the operator;
 * it is the difference between a password surviving in scrollback and a row of dots surviving
 * there.
 */
export function maskTypedEcho(chunk: string): string {
  if (chunk.includes(ESCAPE) || chunk.includes(BACKSPACE)) return chunk;

  return [...chunk].map((char) => (isTerminalTraffic(char) ? char : BULLET)).join('');
}

export type PromptIo = {
  say(line: string): void;
  ask(label: string): Promise<string>;
  askHidden(label: string): Promise<string>;
  close(): void;
};

type ReadStream = NodeJS.ReadableStream & { isTTY?: boolean };
type WriteStream = NodeJS.WritableStream & { isTTY?: boolean; columns?: number };

export class NotInteractiveError extends Error {
  constructor() {
    super(
      'These commands ask for a credential, so they run only on an attached terminal. Start one with `npm run <script>` - for example `npm run db:provision-admin` - in a shell you are typing into, or with `docker exec -it <container> npm run <script>`. Credentials are never read from the environment or from arguments, and no such command will accept them piped in.',
    );
    this.name = 'NotInteractiveError';
  }
}

/**
 * A stream for readline to write to that can be told, one character at a time, whether the
 * text is a password.
 *
 * `decodeStrings: false` is what makes this work: a `Writable` otherwise converts every string
 * to a Buffer before `_write` sees it, and by then the characters the operator typed are
 * indistinguishable from the characters of a cursor move - both are bytes.
 */
class MaskingScreen extends Writable {
  readonly isTTY = true;
  readonly columns: number;

  constructor(
    private readonly sink: WriteStream,
    private readonly masking: () => boolean,
  ) {
    super({ decodeStrings: false });
    this.columns = sink.columns ?? 80;
  }

  override _write(
    chunk: string | Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const text = typeof chunk === 'string' && this.masking() ? maskTypedEcho(chunk) : chunk;
    this.sink.write(text);
    callback();
  }
}

/**
 * The prompts, over the streams given.
 *
 * A field is hidden by muting what reaches the screen on the way back from readline, not by
 * declining to read the answer: the interface is handed a stand-in for the real output that
 * masks printable text while a hidden field is open. The label is written before the question
 * opens, so it reaches the screen in plain words and only the answer becomes bullets.
 */
export function createPromptIo(input: ReadStream, output: WriteStream): PromptIo {
  let hidden = false;
  const rl = createInterface({
    input,
    output: new MaskingScreen(output, () => hidden),
    terminal: true,
  });

  const question = async (label: string, isHidden: boolean): Promise<string> => {
    if (label) output.write(label);
    hidden = isHidden;
    try {
      return await rl.question('');
    } finally {
      hidden = false;
    }
  };

  return {
    say: (line) => {
      output.write(line);
      output.write('\n');
    },
    ask: (label) => question(label, false),
    askHidden: (label) => question(label, true),
    close: () => rl.close(),
  };
}

export function createTerminalPrompt(): PromptIo {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new NotInteractiveError();
  return createPromptIo(process.stdin, process.stdout);
}
