import { describe, expect, it } from 'vitest';
import {
  reduceNavigation,
  type NavigationFrame,
  type NavigationState,
} from '../../app/src/core/navigation';

const sada: NavigationFrame = { key: 'sada', layer: 'grad-sada', selection: null, directory: false };
const map: NavigationFrame = { ...sada, key: 'map' };
const more: NavigationFrame = { ...sada, key: 'more', directory: true };
const stopA: NavigationFrame = {
  key: 'stopA', layer: 'u-pokretu', selection: { kind: 'stop', id: 'A' }, directory: false,
};
const stopB: NavigationFrame = { ...stopA, key: 'stopB', selection: { kind: 'stop', id: 'B' } };
const route: NavigationFrame = { ...stopA, key: 'route', selection: { kind: 'route', id: '1' } };
const route2: NavigationFrame = { ...route, key: 'route2', selection: { kind: 'route', id: '2' } };

function navigation(frames: readonly NavigationFrame[], index = frames.length - 1): NavigationState {
  return { frames, index };
}

function position({ frames, index }: NavigationState) {
  return { keys: frames.map(frame => frame.key), index };
}

describe('reduceNavigation', () => {
  it('replaces a peer detail without adding a Back or Forward stop for the old detail', () => {
    const peer = reduceNavigation(navigation([sada, map, stopA]), { type: 'peer', frame: stopB });
    expect(position(peer)).toEqual({ keys: ['sada', 'map', 'stopB'], index: 2 });

    const back = reduceNavigation(peer, { type: 'back' });
    expect(position(back)).toEqual({ keys: ['sada', 'map', 'stopB'], index: 1 });
    expect(reduceNavigation(back, { type: 'forward' })).toEqual(peer);
  });

  it('keeps exactly three frames after 50 peer selections', () => {
    let state = navigation([sada, map, stopA]);
    for (let i = 1; i <= 50; i++) {
      state = reduceNavigation(state, {
        type: 'peer', frame: { ...stopA, key: `stop-${i}`, selection: { kind: 'stop', id: String(i) } },
      });
    }
    expect(position(state)).toEqual({ keys: ['sada', 'map', 'stop-50'], index: 2 });
  });

  it('retains a route only when a stop is drilled into as its child', () => {
    const state = navigation([sada, map, route]);
    const child = reduceNavigation(state, { type: 'drill', frame: stopA });
    expect(position(child)).toEqual({ keys: ['sada', 'map', 'route', 'stopA'], index: 3 });
    expect(reduceNavigation(child, { type: 'back' }).index).toBe(2);

    const peer = reduceNavigation(state, { type: 'peer', frame: stopA });
    expect(position(peer)).toEqual({ keys: ['sada', 'map', 'stopA'], index: 2 });
  });

  it('discards the old forward branch when drilling after Back', () => {
    const back = reduceNavigation(navigation([sada, map, route, stopA]), { type: 'back' });
    const state = reduceNavigation(back, { type: 'drill', frame: stopB });
    expect(position(state)).toEqual({ keys: ['sada', 'map', 'route', 'stopB'], index: 3 });
  });

  it('discards forward children when their parent is replaced by a peer', () => {
    const state = navigation([sada, map, route, stopA], 2);
    const peer = reduceNavigation(state, { type: 'peer', frame: route2 });
    expect(position(peer)).toEqual({ keys: ['sada', 'map', 'route2'], index: 2 });
  });

  it('keeps Back at Sada without losing the forward branch', () => {
    const root = navigation([sada, map], 0);
    expect(reduceNavigation(root, { type: 'back' })).toEqual(root);
  });

  it('keeps Forward at the last frame', () => {
    const end = navigation([sada, map]);
    expect(reduceNavigation(end, { type: 'forward' })).toEqual(end);
  });

  it('does not replace Sada when there is no current peer detail', () => {
    const root = navigation([sada]);
    expect(reduceNavigation(root, { type: 'peer', frame: stopA })).toEqual(root);
  });

  it('replaces the non-Sada branch instead of stacking tabs', () => {
    const state = navigation([sada, map, route, stopA], 2);
    const directory = reduceNavigation(state, { type: 'tab', frame: more });
    expect(position(directory)).toEqual({ keys: ['sada', 'more'], index: 1 });
    const backOnMap = reduceNavigation(directory, { type: 'tab', frame: map });
    expect(position(backOnMap)).toEqual({ keys: ['sada', 'map'], index: 1 });
    expect(reduceNavigation(backOnMap, { type: 'back' }).index).toBe(0);
  });

  it('clears the non-Sada branch when Sada itself is selected', () => {
    const state = reduceNavigation(navigation([sada, map, route]), { type: 'tab', frame: { ...sada } });
    expect(position(state)).toEqual({ keys: ['sada'], index: 0 });
  });

  it('restores the supplied branch, position, and reachable Forward entries', () => {
    const restored = navigation([sada, map, route, stopB], 2);
    const state = reduceNavigation(navigation([sada, more]), { type: 'restore', state: restored });
    expect(state).toEqual(restored);
    expect(position(reduceNavigation(state, { type: 'forward' }))).toEqual({
      keys: ['sada', 'map', 'route', 'stopB'], index: 3,
    });
  });

  it('does not mutate frozen input state, frames, or action', () => {
    const parent = Object.freeze({ ...map });
    const state = Object.freeze(navigation(Object.freeze([sada, parent, stopA])));
    const frame = Object.freeze({ ...stopB, selection: Object.freeze({ kind: 'stop' as const, id: 'B' }) });
    const action = Object.freeze({ type: 'peer' as const, frame });

    const next = reduceNavigation(state, action);
    expect(position(state)).toEqual({ keys: ['sada', 'map', 'stopA'], index: 2 });
    expect(next.frames[2]).toEqual(frame);
  });
});
