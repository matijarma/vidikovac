// The app's identity: its address, its operator, its repository and the
// contact link. shared/site.json is the one source; .mjs scripts and Python
// read the JSON directly, TypeScript reads it through this module. Changing
// the domain later is one edit to the JSON.
import site from './site.json' with { type: 'json' };

export interface Site {
  /** `https://` + host, no trailing slash. */
  origin: string;
  host: string;
  /** The person who offers the app. */
  operator: string;
  /** The public source repository. */
  repo: string;
  /** Where people write to the operator: the repository's issues. */
  contactUrl: string;
  /** The User-Agent of every outbound fetch. */
  userAgent: string;
}

export const SITE: Site = Object.freeze({ ...site });
