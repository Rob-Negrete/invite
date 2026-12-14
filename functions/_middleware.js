const VISUAL_STATIC_EXT_RE = /\.(css|woff2?|ttf|svg|png|webp|jpg|ico)$/i;

export async function onRequest(context) {
  if (context.env.COMING_SOON !== 'true') {
    return context.next();
  }

  const {pathname} = new URL(context.request.url);
  if (VISUAL_STATIC_EXT_RE.test(pathname)) {
    return context.next();
  }

  const assetResponse = await context.env.ASSETS.fetch(
    new URL('/coming-soon.html', context.request.url)
  );
  const headers = new Headers(assetResponse.headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('X-Robots-Tag', 'noindex, nofollow');

  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers
  });
}
