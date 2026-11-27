/** Shared W3 integration seam. Lane B must replace this only with the identity
 * verified against BOTH loaded motion assets; a feed version is not a release.
 * Until that integration, forecasts and history explicitly record no release. */
export function transitReleaseId(): string | null {
  return null;
}
