function createTurnstileVerifier(secret, hostname) {
  return async function verify(token) {
    if (typeof token !== 'string' || !token || token.length > 2048) return false;

    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({secret, response: token}),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return false;

      const result = await response.json();
      return result?.success === true && result.action === 'guest_login' && result.hostname === hostname;
    } catch {
      return false;
    }
  };
}

module.exports = {createTurnstileVerifier};
