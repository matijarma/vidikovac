export interface LocationContext {
  kind: 'area' | 'device' | 'city';
  lon: number; lat: number; name: string;
}
/** The reference point a distance is measured from when the person has given none: Trg bana J. Jelačića (city/place.ts DEFAULT_PLACE_NAME). */
export function defaultLocation(): LocationContext {
  return {kind:'city',lon:15.97726,lat:45.81286,name:'Trg bana J. Jelačića'};
}
