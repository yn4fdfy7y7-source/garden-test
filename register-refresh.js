if (window.isSecureContext && 'serviceWorker' in navigator) {
  const worker = new URL('refresh-worker.js', document.currentScript.src);
  // Camera and plan also work when this browser disables service workers.
  navigator.serviceWorker.register(worker, {updateViaCache: 'none'}).catch(() => {});
}
