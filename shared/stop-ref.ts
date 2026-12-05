// A stop as the app and the Worker name it: id, name, position and the lines
// that call there. Free of runtime dependencies.

export interface ScreenStop {
  id: string;
  name: string;
  lon: number;
  lat: number;
  routes: string[];
  /** One of the 17 gradske četvrti from the stop's coordinates; absent when the stop lies outside every polygon. */
  district?: string;
}
