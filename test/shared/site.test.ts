import { describe, expect, it } from 'vitest';
import { SITE } from '../../shared/site';

// shared/site.json is the one place that names the app's address, operator,
// repository and contact. These are the relations the rest of the code base
// relies on when it reads it.
describe('SITE', () => {
  it('serves its origin over https on its own host', () => {
    expect(SITE.origin).toBe('https://' + SITE.host);
  });

  it('names its host in the user agent', () => {
    expect(SITE.userAgent).toContain(SITE.host);
  });

  it('takes contact through the repository', () => {
    expect(SITE.contactUrl.startsWith(SITE.repo)).toBe(true);
  });

  it('no longer names the company domain', () => {
    for (const [field, value] of Object.entries(SITE)) expect(value, field).not.toContain('aningfilm');
  });
});
