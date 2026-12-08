const test = require('node:test');
const assert = require('node:assert/strict');
const {createTurnstileVerifier} = require('../api/auth/turnstile');

test('Turnstile requires a successful token for the guest login and public hostname', async (t) => {
  const verify = createTurnstileVerifier('synthetic-secret', 'invite.example');
  const valid = {success: true, action: 'guest_login', hostname: 'invite.example'};
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json(valid));
  assert.equal(await verify(undefined), false);
  assert.equal(await verify('a'.repeat(2049)), false);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(await verify('synthetic-token'), true);
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(options.body.get('response'), 'synthetic-token');

  for (const invalid of [
    {...valid, success: false},
    {...valid, action: 'other'},
    {...valid, hostname: 'other.example'}
  ]) {
    fetchMock.mock.mockImplementation(async () => Response.json(invalid));
    assert.equal(await verify('synthetic-token'), false);
  }
  fetchMock.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal(await verify('synthetic-token'), false);
});
