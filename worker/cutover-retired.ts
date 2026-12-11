// Route-free final OLD deployment used only to apply the seven class deletions.
// No Durable Object exports, scheduled work, storage or public assets remain.
export default {
  fetch(): Response {
    return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
  },
} satisfies ExportedHandler;
