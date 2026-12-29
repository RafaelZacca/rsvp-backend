import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesChallenge } from './pkce';

describe('code challenge', () => {
  // The example in RFC 7636, appendix B.
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

  test('is the SHA-256 of the verifier in base64url', () => {
    assert.equal(matchesChallenge(verifier, challenge), true);
  });

  test('does not match another verifier, the verifier itself or another length', () => {
    assert.equal(matchesChallenge(`${verifier}A`, challenge), false);
    assert.equal(matchesChallenge(challenge, challenge), false);
    assert.equal(matchesChallenge(verifier, challenge.slice(1)), false);
  });
});
