// The map's layers, in their order on screen. Free of runtime dependencies.

export type LayerId =
  | 'grad-sada'
  | 'u-pokretu'
  | 'zrak-i-nebo'
  | 'sigurnost'
  | 'uprava-i-pravo'
  | 'kultura';

export const LAYERS: readonly LayerId[] = [
  'grad-sada',
  'u-pokretu',
  'zrak-i-nebo',
  'sigurnost',
  'uprava-i-pravo',
  'kultura',
];
