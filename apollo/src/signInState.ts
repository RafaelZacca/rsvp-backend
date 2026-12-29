import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';

// Audience of a sign-in state. States and access tokens are signed with the same key, and this
// keeps one from being used as the other.
const SIGN_IN_STATE_AUDIENCE = 'google-sign-in-state';

// How long a sign-in may take on Google's side.
export const SIGN_IN_TTL_SECONDS = 10 * 60;

const digest = (browserKey: string) => createHash('sha256').update(browserKey).digest();

// Creates the OAuth `state` for one sign-in, and the key that ties it to the browser. The browser
// keeps the key in a cookie; the state, which is visible in URLs, carries only the key's hash.
export const createSignInState = (): { state: string; browserKey: string } => {
  const browserKey = randomBytes(32).toString('base64url');
  const state = jwt.sign(
    { browser: digest(browserKey).toString('base64url') },
    process.env.JWT_SECRET!,
    { algorithm: 'HS256', audience: SIGN_IN_STATE_AUDIENCE, expiresIn: SIGN_IN_TTL_SECONDS }
  );
  return { state, browserKey };
};

// Whether `state` is one that createSignInState signed in the last 10 minutes for the browser
// that holds `browserKey`.
export const isValidSignInState = (state: unknown, browserKey: string | undefined): boolean => {
  if (typeof state !== 'string' || !browserKey) return false;

  let claims: jwt.JwtPayload;
  try {
    // maxAge applies the limit from `iat`, whatever `exp` says.
    claims = jwt.verify(state, process.env.JWT_SECRET!, {
      algorithms: ['HS256'],
      audience: SIGN_IN_STATE_AUDIENCE,
      maxAge: SIGN_IN_TTL_SECONDS,
    }) as jwt.JwtPayload;
  } catch {
    return false;
  }
  if (claims.exp === undefined || typeof claims.browser !== 'string') return false;

  const expected = Buffer.from(claims.browser, 'base64url');
  const actual = digest(browserKey);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

// Whether verified claims belong to a sign-in state, which must never pass as an access token.
export const isSignInState = (claims: string | jwt.JwtPayload): boolean =>
  typeof claims !== 'string' && [claims.aud].flat().includes(SIGN_IN_STATE_AUDIENCE);
