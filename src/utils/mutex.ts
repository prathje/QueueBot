/** One at a time, strictly in the order in which it was asked for. */
export class Mutex {
  private readonly waiting: Array<() => void> = [];
  private held = false;

  public acquire(): Promise<void> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  public release(): void {
    const next = this.waiting.shift();
    // Handed on directly: nobody who asks right now gets in between.
    if (next) next();
    else this.held = false;
  }

  public async runExclusive<T>(callback: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await callback();
    } finally {
      this.release();
    }
  }
}
