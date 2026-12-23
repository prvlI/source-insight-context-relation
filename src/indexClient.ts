import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { IndexRequest, IndexResult } from './indexWorker';

/** One lazy worker per extension host. ProjectIndex bounds the number of in-flight files. */
export class IndexClient {
  private worker?: Worker;
  private stopped = false;
  private serial = 0;
  private readonly pending = new Map<number, {
    resolve: (value: IndexResult) => void;
    reject: (error: Error) => void;
  }>();

  private start(): Worker {
    const worker = new Worker(join(__dirname, 'indexWorker.js'));
    worker.on('message', ({ id, result, error }) => {
      const task = this.pending.get(id);
      if (!task) { return; }
      this.pending.delete(id);
      if (error) { task.reject(new Error(error)); } else { task.resolve(result); }
    });
    worker.on('error', error => this.fail(worker, error));
    worker.on('exit', code => this.fail(worker, new Error(`Index worker exited (${code})`)));
    return worker;
  }

  private fail(worker: Worker, error: Error): void {
    if (worker !== this.worker) { return; }
    this.worker = undefined;
    for (const task of this.pending.values()) { task.reject(error); }
    this.pending.clear();
  }

  async index(request: IndexRequest): Promise<IndexResult> {
    if (this.stopped) { throw new Error('Index worker disposed'); }
    const worker = this.worker ??= this.start();
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, request });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  dispose(): void {
    this.stopped = true;
    const worker = this.worker;
    if (!worker) { return; }
    this.fail(worker, new Error('Index worker disposed'));
    void worker.terminate();
  }
}
