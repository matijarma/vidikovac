// The map's layers, in their order on screen. Free of runtime dependencies.

export type LayerId =
  | 'grad-sada'
  | 'u-pokretu'
  | 'zrak-i-nebo'
  | 'uprava-i-pravo'
  | 'kultura'
  | 'statistika';

export const LAYERS: readonly LayerId[] = [
  'grad-sada',
  'u-pokretu',
  'zrak-i-nebo',
  'uprava-i-pravo',
  'kultura',
  'statistika',
];
