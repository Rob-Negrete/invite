const VISUAL_STATIC_EXT_RE = /\.(css|woff2?|ttf|svg|png|webp|jpg|ico)$/i;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (env.COMING_SOON === 'true' && !VISUAL_STATIC_EXT_RE.test(url.pathname)) {
      const assetResponse = await env.ASSETS.fetch(new URL('/coming-soon.html', url));
      const headers = new Headers(assetResponse.headers);
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      headers.set('X-Robots-Tag', 'noindex, nofollow');

      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) {
        return Response.json({error: 'Origen no permitido.'}, {status: 403});
      }

      let upstream;
      try {
        upstream = new URL(env.API_ORIGIN);
        const isLocalUpstream = ['localhost', '127.0.0.1'].includes(upstream.hostname);
        const validProtocol = upstream.protocol === 'https:' || (isLocalUpstream && upstream.protocol === 'http:');
        if (!validProtocol || upstream.origin === url.origin) {
          throw new Error('Invalid API origin');
        }
      } catch {
        return Response.json({error: 'La API no está configurada.'}, {status: 503});
      }

      upstream.pathname = url.pathname;
      upstream.search = url.search;
      const forwarded = new Request(upstream, request);
      forwarded.headers.delete('Host');
      forwarded.headers.delete('X-Worker-Origin-Token');
      forwarded.headers.delete('x-api-key');
      if (env.WORKER_ORIGIN_TOKEN) {
        forwarded.headers.set('X-Worker-Origin-Token', env.WORKER_ORIGIN_TOKEN);
      }
      if (env.API_KEY) {
        forwarded.headers.set('x-api-key', env.API_KEY);
      }
      if (origin !== null) {
        // Render validates Origin against the host receiving the request.
        forwarded.headers.set('Origin', upstream.origin);
      }

      try {
        return await fetch(forwarded, {redirect: 'manual', cache: 'no-store'});
      } catch {
        return Response.json({error: 'La API no está disponible.'}, {status: 502});
      }
    }

    if (url.pathname === '/') url.pathname = '/index-canva.html';
    if (url.pathname === '/host/check-in') url.pathname = '/host/check-in.html';
    if (url.pathname === '/admin') url.pathname = '/admin.html';
    return env.ASSETS.fetch(new Request(url, request));
  }
};
