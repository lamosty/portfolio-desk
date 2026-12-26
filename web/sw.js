/* Public shell only. Authenticated HTML, APIs, login and auth responses never enter CacheStorage.
   A loaded page retains its dated in-memory view offline; a cold start requires login online. */
const CACHE='oml-shell-v3';
const ASSETS=['/css/desk.css','/css/site.css','/js/site.js','/js/site-ask.js','/js/site-view.js','/js/site-pages.js','/js/site-theme.js','/js/site-time.js','/js/site-prices.js','/js/site-returns.js','/js/util.js','/js/markdown.js','/js/charts.js','/js/chart-scale.js','/fonts/Geist-Variable.woff2','/fonts/GeistMono-Variable.woff2','/icon.svg','/icon-180.png','/icon-192.png','/icon-512.png','/manifest.webmanifest'];
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',event=>event.waitUntil((async()=>{for(const key of await caches.keys())if(key.startsWith('oml-shell-')&&key!==CACHE)await caches.delete(key);await self.clients.claim();})()));
self.addEventListener('message',event=>{if(event.data?.type==='clear')event.waitUntil(caches.delete(CACHE));});
self.addEventListener('fetch',event=>{
 const url=new URL(event.request.url);
 if(event.request.method!=='GET'||url.origin!==self.location.origin)return;
 if(event.request.mode==='navigate'){
 event.respondWith(fetch(event.request).catch(()=>new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Offline · Portfolio Desk</title><main style="font:16px system-ui;padding:32px;max-width:480px"><strong>Portfolio Desk</strong><p>AI portfolio management you run yourself. The agents research and size every idea; you decide every trade.</p><h1>You are offline</h1><p>Reconnect to sign in and read your latest snapshot. Private account data is not stored in the offline cache.</p><a href="/">Try again</a></main>',{headers:{'content-type':'text/html','cache-control':'no-store'}})));return;
 }
 if(!ASSETS.includes(url.pathname))return;
 event.respondWith((async()=>{const cache=await caches.open(CACHE),cached=await cache.match(event.request);const network=fetch(event.request).then(async r=>{if(r.ok&&!r.redirected&&new URL(r.url).pathname===url.pathname)await cache.put(event.request,r.clone());return r;});if(cached){event.waitUntil(network.catch(()=>{}));return cached;}return network;})());
});
