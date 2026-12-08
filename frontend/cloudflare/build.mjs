import {cp, mkdir, rm} from 'node:fs/promises';

const dist = new URL('./dist/', import.meta.url);
await rm(dist, {recursive: true, force: true});
await mkdir(new URL('host/', dist), {recursive: true});

await Promise.all([
  cp(new URL('../app/index-canva.html', import.meta.url), new URL('index-canva.html', dist)),
  cp(new URL('../app/host-check-in.html', import.meta.url), new URL('host/check-in.html', dist)),
  cp(new URL('../assets/', import.meta.url), new URL('assets/', dist), {recursive: true})
]);
