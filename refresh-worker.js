// Keep bookmarked camera routes current using the browser's own HTTP cache.
// Unchanged files can be validated by ETag, including the large vision library.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const scope = new URL(self.registration.scope);
const staticFile = /\.(?:html|js|css|json|wasm|png|jpe?g|webp|svg)$/i;

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  if (request.headers.has('range') || request.cache === 'only-if-cached' || request.cache === 'no-store') return;
  const directoryPage = request.mode === 'navigate' && url.pathname.endsWith('/');
  if (!directoryPage && !staticFile.test(url.pathname)) return;
  event.respondWith(revalidate(request));
});

async function revalidate(request) {
  let response;
  try {
    response = await fetch(request, {cache: 'no-cache'});
  } catch (error) {
    if (request.signal.aborted) throw error;
    response = await fetch(request, {cache: 'only-if-cached', mode: 'same-origin'});
  }
  if (response.status !== 200 || response.type !== 'basic' || response.redirected) return response;
  // Keep the validated HTTP copy, but do not let the renderer reuse an older
  // module or stylesheet on the next visit without consulting this worker.
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}
