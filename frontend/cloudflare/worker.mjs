export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) {
        return Response.json({error: 'Origen no permitido.'}, {status: 403});
      }

      let upstream;
      try {
        upstream = new URL(env.API_ORIGIN);
        if (upstream.protocol !== 'https:' || upstream.origin === url.origin) {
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
      if (env.WORKER_ORIGIN_TOKEN) {
        forwarded.headers.set('X-Worker-Origin-Token', env.WORKER_ORIGIN_TOKEN);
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
    return env.ASSETS.fetch(new Request(url, request));
  }
};
