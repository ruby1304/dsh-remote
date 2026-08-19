'use strict'

const CACHE = 'dsh-remote-shell-v1'
const SHELL = [
  '/m/',
  '/m/mobile.css',
  '/m/mobile.js',
  '/m/manifest.webmanifest',
  '/m/icon-192.png',
  '/m/icon-512.png',
  '/m/icon-maskable-512.png',
]
const NEVER_CACHE_PREFIXES = ['/m/api/', '/m/pair', '/m/unpair', '/m/events']

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.method !== 'GET') return
  if (NEVER_CACHE_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return
  if (!SHELL.includes(url.pathname)) return
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone()
          void caches.open(CACHE).then(cache => cache.put(request, copy))
        }
        return response
      })
      .catch(async () => (await caches.match(request)) ?? Response.error()),
  )
})
