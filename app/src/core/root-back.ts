/** The caller resets the gate when leaving the eligible root context. */
export function createRootBackGate({ now, windowMs }: { now: () => number; windowMs: number }): {
  press(): 'hint' | 'release';
  reset(): void;
} {
  let armedAt: number | undefined;

  return {
    press() {
      const time = now();
      if (armedAt !== undefined && time - armedAt < windowMs) {
        armedAt = undefined;
        return 'release';
      }
      armedAt = time;
      return 'hint';
    },
    reset() {
      armedAt = undefined;
    },
  };
}
