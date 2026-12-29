import { createHash, timingSafeEqual } from 'crypto';

// Proof Key for Code Exchange (RFC 7636), S256 only. The client keeps a random verifier and starts
// the sign-in with its challenge, BASE64URL(SHA-256(verifier)). Only the holder of the verifier can
// finish it.

export const isCodeChallenge = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{43}$/.test(value);

export const isCodeVerifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.~-]{43,128}$/.test(value);

export const matchesChallenge = (verifier: string, challenge: string): boolean => {
  const expected = Buffer.from(challenge);
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};
