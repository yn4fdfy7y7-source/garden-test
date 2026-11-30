export function startCameraWorker(url) {
  // WebKit can reuse a worker script fetched before the page came under
  // service worker control. Use a separate, stable key for validated scripts.
  try {
    if (navigator.serviceWorker?.controller) url.searchParams.set('validated', '1');
  } catch { /* Service workers may be disabled in an embedded browser. */ }
  return new Worker(url);
}
