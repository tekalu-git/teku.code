/* TekuCode Mobile shell cache.
 *
 * Everything comes from the loopback server in the same process, so the network
 * path is the fast one and the cache is only a fallback: a stale app.js is far
 * worse than a cold start. Navigations and assets are network-first; the cache
 * exists so a restarted server does not leave a blank screen.
 *
 * API calls are never cached or intercepted.
 */
const VERSION = 'teku-mobile-v6'
const SHELL = ['/', '/style.css', '/app.js', '/surfaces.js', '/shell.js', '/manifest.webmanifest']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {})
        }
        return response
      })
      .catch(async () => {
        const cached = await caches.match(request)
        if (cached) return cached
        if (request.mode === 'navigate') return (await caches.match('/')) || Response.error()
        return Response.error()
      }),
  )
})
