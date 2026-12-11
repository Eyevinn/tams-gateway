import { describe, it, expect } from 'vitest';
import { StepTimer } from './stepTimer';

describe('StepTimer', () => {
  it('has no header when no step ran', () => {
    expect(new StepTimer().header()).toBeUndefined();
  });

  it('records steps and formats a Server-Timing header', async () => {
    const timer = new StepTimer();
    const value = await timer.time('a', async () => 42);
    timer.add('b', 1.26);
    expect(value).toBe(42);
    expect(timer.fields().b).toBe(1.3);
    expect(timer.header()).toMatch(/^a;dur=\d+(\.\d)?, b;dur=1\.3$/);
  });

  it('accumulates repeated steps and records a step that throws', async () => {
    const timer = new StepTimer();
    timer.add('x', 1);
    timer.add('x', 2);
    expect(timer.fields().x).toBe(3);
    await expect(
      timer.time('boom', async () => {
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect('boom' in timer.fields()).toBe(true);
  });
});
