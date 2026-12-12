// Per-request step timing for the live segment path.
//
// A StepTimer measures how long named steps of one request take and reports
// them two ways: a `Server-Timing` response header (visible to the client and to
// browser dev tools) and a structured log field on the request's pino logger.
// It uses performance.now() and a plain object, so the overhead per step is
// negligible and no dependency is needed. A step run more than once (a retry)
// accumulates.

export class StepTimer {
  private readonly steps = new Map<string, number>();

  // Run `fn`, adding its duration (also when it throws) to step `name`.
  async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.add(name, performance.now() - start);
    }
  }

  add(name: string, ms: number): void {
    this.steps.set(name, (this.steps.get(name) ?? 0) + ms);
  }

  // Durations in milliseconds, rounded to 0.1 ms, keyed by step name.
  fields(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [name, ms] of this.steps) out[name] = Math.round(ms * 10) / 10;
    return out;
  }

  // Value for a `Server-Timing` header, e.g. `bulk;dur=3.2, revs;dur=1.1`, or
  // undefined when no step ran.
  header(): string | undefined {
    const entries = Object.entries(this.fields());
    if (entries.length === 0) return undefined;
    return entries.map(([name, ms]) => `${name};dur=${ms}`).join(', ');
  }
}
