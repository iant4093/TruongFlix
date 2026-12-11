let registration: Promise<ServiceWorkerRegistration> | null = null;

export function registerOfflineShell() {
  if (!import.meta.env.PROD || !window.isSecureContext || !('serviceWorker' in navigator)) return null;
  registration ??= navigator.serviceWorker.register('/offline-worker.js').catch((error) => {
    registration = null;
    throw error;
  });
  return registration;
}

export async function requireOfflineShell() {
  const worker = registerOfflineShell();
  // On plain HTTP, copies are available from the open tab even without an offline entry page.
  if (!worker) return;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      worker.then(() => navigator.serviceWorker.ready),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Offline setup took too long.')), 12_000);
      }),
    ]);
  } catch {
    throw new Error('This browser couldn’t set up offline playback. Reload the library and try again.');
  } finally {
    clearTimeout(deadline);
  }
}
