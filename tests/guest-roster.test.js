const test = require('node:test');
const assert = require('node:assert/strict');
const {createAuthService} = require('../api/auth/service');

test('roster refresh preserves sessions and PIN limits and rejects invalid updates', () => {
  const guest = {
    token: 'synthetic-token',
    guest: 'Invitado de prueba',
    max_companions: 0,
    relationship: 'FRIEND',
    table: '1',
    last4_phone: '0042',
    type: 'INDIVIDUAL'
  };
  const auth = createAuthService([guest], 'synthetic-session-secret');
  const req = {socket: {remoteAddress: '127.0.0.1'}};
  const {authenticated, tokenHash} = auth.authenticate(req, guest.token, '0042');
  assert.equal(authenticated, true);
  const session = auth.createSessionCookie(tokenHash, Date.now() + 60000);
  for (let attempt = 0; attempt < 5; attempt++) {
    auth.authenticate(req, guest.token, '9999');
  }

  auth.replaceGuests([{...guest, table: '2'}]);
  assert.equal(auth.readSession(`xv_invitation_session=${session}`).tokenHash, tokenHash);
  assert.equal(auth.getGuestByTokenHash(tokenHash).table, '2');
  assert.equal(auth.authenticate(req, guest.token, '0042').rateLimited, true);

  assert.throws(() => auth.replaceGuests([guest, guest]), /duplicada/);
  assert.equal(auth.getGuestByTokenHash(tokenHash).table, '2');
});
