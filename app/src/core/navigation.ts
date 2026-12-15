import type { LayerId } from '../../../shared/layers';
import type { PublicSelection } from '../../../worker/public-selection';

export type NavigationFrame = {
  key: string;
  layer: LayerId;
  selection: PublicSelection | null;
  directory: boolean;
};

/** Sada is the first frame; frames after index are reachable by Forward. */
export type NavigationState = { frames: readonly NavigationFrame[]; index: number };

export type NavigationAction =
  | { type: 'drill'; frame: NavigationFrame }
  | { type: 'peer'; frame: NavigationFrame }
  | { type: 'tab'; frame: NavigationFrame }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'restore'; state: NavigationState };

export function reduceNavigation(state: NavigationState, action: NavigationAction): NavigationState {
  switch (action.type) {
    case 'drill': {
      const index = state.index + 1;
      return { frames: [...state.frames.slice(0, index), action.frame], index };
    }
    case 'peer':
      if (state.index === 0) return state;
      return { frames: [...state.frames.slice(0, state.index), action.frame], index: state.index };
    case 'tab': {
      const root = state.frames[0];
      if (!root) return state;
      return action.frame.key === root.key
        ? { frames: [root], index: 0 }
        : { frames: [root, action.frame], index: 1 };
    }
    case 'back':
      return state.index > 0 ? { ...state, index: state.index - 1 } : state;
    case 'forward':
      return state.index < state.frames.length - 1 ? { ...state, index: state.index + 1 } : state;
    case 'restore':
      return action.state;
  }
}
