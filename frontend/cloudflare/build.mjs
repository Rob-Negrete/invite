import {cp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';

const siteKey = process.env.TURNSTILE_SITE_KEY ?? '';
if (siteKey && !/^[A-Za-z0-9_-]+$/.test(siteKey)) throw new Error('Invalid TURNSTILE_SITE_KEY.');
const otpMode = (process.env.OTP_MODE || 'direct').trim().toLowerCase();
if (otpMode !== 'direct' && otpMode !== 'inverted') {
  throw new Error('Invalid OTP_MODE. Expected "direct" or "inverted".');
}
const invitation = await readFile(new URL('../app/index-canva.html', import.meta.url), 'utf8');
const invitationHtml = invitation
  .replace('data-turnstile-sitekey=""', 'data-turnstile-sitekey="' + siteKey + '"')
  .replace('data-otp-mode="direct"', 'data-otp-mode="' + otpMode + '"');

const dist = new URL('./dist/', import.meta.url);
await rm(dist, {recursive: true, force: true});
await mkdir(new URL('host/', dist), {recursive: true});

await Promise.all([
  writeFile(new URL('index-canva.html', dist), invitationHtml),
  cp(new URL('../app/host-check-in.html', import.meta.url), new URL('host/check-in.html', dist)),
  cp(new URL('../app/admin.html', import.meta.url), new URL('admin.html', dist)),
  cp(new URL('../coming-soon.html', import.meta.url), new URL('coming-soon.html', dist)),
  cp(new URL('../assets/', import.meta.url), new URL('assets/', dist), {recursive: true})
]);
