// The size cap of the old twin's learned-state import, alone in a module that imports nothing, so the admin route
// (reached from the router) can cap the body without bundling the importer's parser (test/architecture/thin-worker.test.ts).
export const IMPORT_MAX_BYTES = 64 * 1024 * 1024;
