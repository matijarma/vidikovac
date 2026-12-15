import { describe, expect, it } from 'vitest';
import { createRootBackGate } from '../../app/src/core/root-back';

function setup(windowMs = 2000) {
  let time = 0;
  const gate = createRootBackGate({ now: () => time, windowMs });
  return { gate, at: (ms: number) => { time = ms; } };
}

describe('createRootBackGate', () => {
  it('hints on the first press', () => {
    const { gate } = setup();
    expect(gate.press()).toBe('hint');
  });

  it('releases on a second press just before two seconds', () => {
    const { gate, at } = setup();
    gate.press();
    at(1999);
    expect(gate.press()).toBe('release');
  });

  it.each([2000, 2001])('hints and rearms at %i ms', elapsed => {
    const { gate, at } = setup();
    gate.press();
    at(elapsed);
    expect(gate.press()).toBe('hint');
    at(elapsed + 1999);
    expect(gate.press()).toBe('release');
  });

  it('disarms when navigation away calls reset', () => {
    const { gate, at } = setup();
    gate.press();
    at(500);
    gate.reset();
    at(1000);
    expect(gate.press()).toBe('hint');
  });

  it('requires a fresh hint after a release', () => {
    const { gate, at } = setup();
    gate.press();
    at(500);
    expect(gate.press()).toBe('release');
    at(600);
    expect(gate.press()).toBe('hint');
  });

  it('uses the supplied window', () => {
    const { gate, at } = setup(300);
    gate.press();
    at(300);
    expect(gate.press()).toBe('hint');
  });
});
