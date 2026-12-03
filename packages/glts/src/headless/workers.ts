import { Worker as Thread } from "node:worker_threads";

/**
 * The thread's code: a dedicated worker's global scope around the module at `workerData.url`. Kept as source, which
 * neither compilers nor test transforms rewrite, since it runs in a realm of its own.
 */
const workerScope = `(async () => {
  const { parentPort: port, workerData } = process.getBuiltinModule("node:worker_threads");
  const events = new EventTarget();
  let onmessage = null;
  // Workers recognize their scope with globalThis instanceof WorkerGlobalScope.
  function WorkerGlobalScope() {}
  WorkerGlobalScope.prototype = Object.getPrototypeOf(globalThis);
  Object.defineProperties(globalThis, {
    self: { value: globalThis },
    WorkerGlobalScope: { value: WorkerGlobalScope },
    postMessage: { value: (message, options = []) => port.postMessage(message, Array.isArray(options) ? options : options.transfer ?? []) },
    close: { value: () => port.close() },
    addEventListener: { value: events.addEventListener.bind(events) },
    removeEventListener: { value: events.removeEventListener.bind(events) },
    dispatchEvent: { value: events.dispatchEvent.bind(events) },
    onmessage: { get: () => onmessage, set: (handler) => { onmessage = handler; } },
  });
  await import(workerData.url);
  // The port queues messages until it has a listener, so none arrives before the module has run, as in browsers.
  port.on("message", (data) => {
    const event = new MessageEvent("message", { data });
    onmessage?.(event);
    events.dispatchEvent(event);
  });
})()`;

/**
 * A browser module worker running in a Node thread; the module must be a file. Unlike a browser's, an error the worker
 * throws ends its thread after the error event, and later messages go nowhere.
 */
class ModuleWorker extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly #thread: Thread;

  constructor(url: string | URL) {
    super();
    const module = new URL(url);
    if (module.protocol !== "file:") throw new Error(`Headless module workers run only file: modules, not ${module.href}`);
    this.#thread = new Thread(workerScope, { eval: true, workerData: { url: module.href } });
    this.#thread.on("message", (data: unknown) => this.#dispatch(new MessageEvent("message", { data }), this.onmessage));
    this.#thread.on("messageerror", (data: unknown) => this.#dispatch(new MessageEvent("messageerror", { data }), this.onmessageerror));
    this.#thread.on("error", (error: Error) => {
      // Node has no ErrorEvent; workers read the message as from one. Browsers report the errors nobody cancels.
      const event = Object.assign(new Event("error", { cancelable: true }), { error, message: error.message });
      if (this.#dispatch(event, this.onerror)) console.error(error);
    });
  }

  postMessage(message: unknown, options: readonly Transferable[] | StructuredSerializeOptions = []): void {
    // Node's transfer list takes ArrayBuffers and ports, as the browser's does for the messages workers exchange.
    const transfer = Array.isArray(options) ? options : "transfer" in options ? options.transfer ?? [] : [];
    this.#thread.postMessage(message, transfer);
  }

  terminate(): void {
    void this.#thread.terminate();
  }

  #dispatch<T extends Event>(event: T, handler: ((event: T) => void) | null): boolean {
    handler?.call(this, event);
    return this.dispatchEvent(event);
  }
}

/**
 * A `Worker` constructor that runs module workers in Node threads and classic ones as `classic` does, and `dispose`,
 * which terminates the workers it made: their threads would otherwise keep the process running.
 */
export function sessionWorkers(classic: typeof Worker): {
  Worker: unknown;
  /**
   * Settles as `work` does, or rejects first with the error of a worker error event no listener cancels, since a load
   * waiting on the failed task would never settle. Outside it, error events no listener cancels are logged, as browsers do.
   */
  race: <T>(work: Promise<T>) => Promise<T>;
  dispose: () => void;
} {
  const made: { terminate(): void }[] = [];
  let fail: ((error: unknown) => void) | undefined;
  function create(url: string | URL, options?: WorkerOptions): object {
    const worker = options?.type === "module" ? new ModuleWorker(url) : new classic(url, options);
    // Decided after every listener ran, as the workers dispatch their error events through it; cancelled, so the worker
    // does not also log the error the session fails with.
    const dispatch = worker.dispatchEvent.bind(worker);
    worker.dispatchEvent = (event) => {
      const uncancelled = dispatch(event);
      if (!uncancelled || event.type !== "error" || !fail) return uncancelled;
      fail("error" in event ? event.error : event);
      return false;
    };
    made.push(worker);
    return worker;
  }
  return {
    Worker: create,
    race: async (work) => {
      try { return await new Promise((resolve, reject) => { fail = reject; work.then(resolve, reject); }); }
      finally { fail = undefined; }
    },
    dispose: () => { for (const worker of made) worker.terminate(); },
  };
}
