import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';
import { isCodeChallenge } from './pkce';

// Audience of a sign-in state. States and access tokens are signed with the same key: this is how
// the callback refuses an access token sent as a state, and Apollo a state sent as an access token.
// Hasura doesn't check it. It refuses a state because a state has no Hasura claims, so never add
// them to one.
const SIGN_IN_STATE_AUDIENCE = 'google-sign-in-state';

// How long a sign-in may take on Google's side.
export const SIGN_IN_TTL_SECONDS = 10 * 60;

const digest = (browserKey: string) => createHash('sha256').update(browserKey).digest();

// Creates the OAuth `state` for one sign-in, and the key that ties it to the browser. The browser
// keeps the key in a cookie; the state, which is visible in URLs, carries only the key's hash. The
// state also carries the web app's code challenge (see pkce.ts), which is not a secret.
export const createSignInState = (codeChallenge: string): { state: string; browserKey: string } => {
  const browserKey = randomBytes(32).toString('base64url');
  const state = jwt.sign(
    { browser: digest(browserKey).toString('base64url'), code_challenge: codeChallenge },
    process.env.JWT_SECRET!,
    { algorithm: 'HS256', audience: SIGN_IN_STATE_AUDIENCE, expiresIn: SIGN_IN_TTL_SECONDS }
  );
  return { state, browserKey };
};

// The code challenge in `state`, or undefined unless createSignInState signed it in the last 10
// minutes for the browser that holds `browserKey`.
export const readSignInState = (
  state: unknown,
  browserKey: string | undefined
): string | undefined => {
  if (typeof state !== 'string' || !browserKey) return undefined;

  let claims: jwt.JwtPayload;
  try {
    // maxAge applies the limit from `iat`, whatever `exp` says.
    claims = jwt.verify(state, process.env.JWT_SECRET!, {
      algorithms: ['HS256'],
      audience: SIGN_IN_STATE_AUDIENCE,
      maxAge: SIGN_IN_TTL_SECONDS,
    }) as jwt.JwtPayload;
  } catch {
    return undefined;
  }
  if (claims.exp === undefined || typeof claims.browser !== 'string') return undefined;
  if (!isCodeChallenge(claims.code_challenge)) return undefined;

  const expected = Buffer.from(claims.browser, 'base64url');
  const actual = digest(browserKey);
  return expected.length === actual.length && timingSafeEqual(expected, actual)
    ? claims.code_challenge
    : undefined;
};

// Whether verified claims belong to a sign-in state, which must never pass as an access token.
export const isSignInState = (claims: string | jwt.JwtPayload): boolean =>
  typeof claims !== 'string' && [claims.aud].flat().includes(SIGN_IN_STATE_AUDIENCE);
