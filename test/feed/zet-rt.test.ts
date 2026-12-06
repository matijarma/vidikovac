import { describe, expect, it } from 'vitest';
import { delayWords, routeLabel } from '../../worker/twin/zet-rt';
import { TEASER_BOX_CENTRE, TEASER_BOX_HALF_M, inTeaserBox } from '../../scripts/lib/grade-area';

const routes = { '12': { shortName: '12', longName: 'Ljubljanica - Dubec', type: 0 } };

describe('routeLabel and delayWords', () => {
  it('names a known route and falls back to its id', () => {
    expect(routeLabel('12', routes)).toBe('12 Ljubljanica - Dubec');
    expect(routeLabel('268', routes)).toBe('Linija 268');
    expect(routeLabel('6', { '6': { shortName: '6', longName: '', type: 0 } })).toBe('Linija 6');
  });

  it('says lateness and earliness in Croatian', () => {
    expect(delayWords(0)).toBe('na vrijeme');
    expect(delayWords(29)).toBe('na vrijeme');
    expect(delayWords(-29)).toBe('na vrijeme');
    expect(delayWords(102)).toBe('kasni 2 min');
    expect(delayWords(-102)).toBe('rani 2 min');
    expect(delayWords(60)).toBe('kasni 1 min');
  });
});

// Replay grading uses this subset around Trg bana Jelačića.
describe('inTeaserBox', () => {
  it('is centred on Trg bana Jelačića with a half-side that covers half the field span plus one stop spacing', () => {
    expect(TEASER_BOX_CENTRE).toEqual({ lon: 15.9769, lat: 45.813 });
    expect(TEASER_BOX_HALF_M).toBe(1900);
  });
  it('keeps the square itself and a point 1 km east, and drops Dubrava and Črnomerec', () => {
    expect(inTeaserBox(15.9769, 45.813)).toBe(true);
    expect(inTeaserBox(15.9898, 45.813)).toBe(true); // ~1.0 km east
    expect(inTeaserBox(16.06, 45.83)).toBe(false); // Dubrava, ~6.5 km east
    expect(inTeaserBox(15.94, 45.813)).toBe(false); // Črnomerec, ~2.9 km west
    // 45.83 sits 1,892 m north of the centre -- inside the box now that the
    // half-side is 1900 m, so the "outside, due north" fixture point moves
    // out to 45.832 (~2.1 km) to stay outside.
    expect(inTeaserBox(15.9769, 45.832)).toBe(false); // ~2.1 km north
  });
});
