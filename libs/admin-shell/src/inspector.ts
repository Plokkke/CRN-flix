import { setTimeout as sleep } from 'node:timers/promises';

type CdpReply = { id: number; result?: unknown; error?: { message: string } };
type EvaluateResult = {
  result?: { value?: unknown };
  exceptionDetails?: { text: string; exception?: { description?: string } };
};

const ACTIVATION_TIMEOUT_MS = 5_000;
const CLOSE_DELAY_MS = 200;
const BUSY_PROBE_MS = 2_000;
const TIMED_OUT = Symbol('timed out');
const EVENT_LOOP_PROBE = {
  expression: 'new Promise((resolve) => setImmediate(() => resolve(0)))',
  awaitPromise: true,
};

async function debuggerUrl(port: number): Promise<string | null> {
  try {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
      webSocketDebuggerUrl: string;
    }[];
    return targets[0]?.webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

async function pollUntil<T>(probe: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== null) {
      return found;
    }
    await sleep(100);
  }
  return null;
}

/** Opens the process's inspector (SIGUSR1) unless it already listens; `opened` says whether we must close it. */
async function activateInspector(pid: number, port: number): Promise<{ url: string; opened: boolean }> {
  const already = await debuggerUrl(port);
  if (already) {
    return { url: already, opened: false };
  }
  process.kill(pid, 'SIGUSR1');
  const url = await pollUntil(() => debuggerUrl(port), ACTIVATION_TIMEOUT_MS);
  if (!url) {
    throw new Error(`Process ${pid} did not open its inspector on 127.0.0.1:${port}`);
  }
  return { url, opened: true };
}

/**
 * Closes an inspector we opened and waits until it is gone: `inspector.close()` blocks the main thread
 * while a connection remains, so the next call must not connect to an inspector about to close.
 */
async function closeInspector(session: InspectorSession, port: number): Promise<void> {
  await session.scheduleClose().catch(() => undefined);
  session.disconnect();
  await pollUntil(async () => ((await debuggerUrl(port)) ? null : true), ACTIVATION_TIMEOUT_MS);
}

/** Opens the target's inspector for one use (unless someone else already had it open), then closes it. */
export async function withInspector<T>(
  pid: number,
  port: number,
  use: (session: InspectorSession) => Promise<T>,
): Promise<T> {
  const { url, opened } = await activateInspector(pid, port);
  const session = await InspectorSession.connect(url);
  try {
    return await use(session);
  } finally {
    if (opened) {
      await closeInspector(session, port);
    } else {
      session.disconnect();
    }
  }
}

export class InspectorSession {
  private nextId = 1;
  private readonly pending = new Map<number, (reply: CdpReply) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data)) as CdpReply;
      this.pending.get(reply.id)?.(reply);
      this.pending.delete(reply.id);
    });
    socket.addEventListener('close', () => {
      this.pending.forEach((settle, id) => settle({ id, error: { message: 'Inspector connection closed' } }));
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<InspectorSession> {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`Cannot connect to ${url}`)), { once: true });
    });
    return new InspectorSession(socket);
  }

  send(method: string, params: object = {}): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (reply) => (reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result)));
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  private async answers(method: string, params: object, timeoutMs: number): Promise<unknown> {
    return Promise.race([this.send(method, params), sleep(timeoutMs, TIMED_OUT)]);
  }

  /**
   * Past the timeout, an event loop that still turns means the script only awaits: it goes on in the
   * background. A stuck one means a synchronous script holds the main thread: terminated (scripts start in
   * their own macrotask, see `script.ts`, or the inspector could not interrupt them). The probe must need a
   * loop turn: the inspector answers a plain evaluate even from a busy thread.
   */
  private async giveUp(timeoutMs: number): Promise<never> {
    if ((await this.answers('Runtime.evaluate', EVENT_LOOP_PROBE, BUSY_PROBE_MS)) !== TIMED_OUT) {
      throw new Error(`No answer after ${timeoutMs} ms: the script still awaits and goes on in the background`);
    }
    await this.answers('Runtime.terminateExecution', {}, BUSY_PROBE_MS);
    throw new Error(`No answer after ${timeoutMs} ms: the script held the main thread and was terminated`);
  }

  /** Evaluates an expression whose promise resolves to text. */
  async evaluate(expression: string, timeoutMs: number): Promise<string> {
    const params = { expression, awaitPromise: true, returnByValue: true };
    const outcome = await this.answers('Runtime.evaluate', params, timeoutMs);
    if (outcome === TIMED_OUT) {
      return this.giveUp(timeoutMs);
    }
    const { result, exceptionDetails } = outcome as EvaluateResult;
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return String(result?.value);
  }

  /** Asks the process to close its inspector shortly, once this session has left. */
  async scheduleClose(): Promise<void> {
    await this.send('Runtime.evaluate', {
      expression: `setTimeout(() => process.getBuiltinModule('node:inspector').close(), ${CLOSE_DELAY_MS}).unref(); 0`,
    });
  }

  disconnect(): void {
    this.socket.close();
  }
}
