// /prijava/ (hosted page only): the optional, once-per-document engagement count
// (app/src/engagement.ts). The document's own behaviours stay in prijava.js, a
// plain script that also runs inline from the submitted file on disk; this
// module is added beside it by scripts/build-prijava.mjs for the hosted variant
// alone, so the file never carries it. The live statistics the page opens in a
// dialog are part of this page, never a count of their own (the framed
// /statistika/ excludes itself).
import { startEngagement } from '../engagement';

startEngagement({ surface: 'proposal' });
