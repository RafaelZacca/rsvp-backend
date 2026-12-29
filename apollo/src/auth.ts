import {
  CookieOptions,
  ErrorRequestHandler,
  Request,
  RequestHandler,
  Response,
  Router,
  json,
} from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { callHasuraAsAdmin } from './schema/hasura';
import { getWebAppUrl } from './config';
import { HttpError, RequestError, asyncHandler, errorHandler, logFailure } from './http';
import { isCodeChallenge, isCodeVerifier, matchesChallenge } from './pkce';
import { SignedInUser, createSignInCode, takeSignIn } from './signInCodes';
import { SIGN_IN_TTL_SECONDS, createSignInState, readSignInState } from './signInState';

dotenv.config();

const router = Router();

// A request to Google that takes longer counts as Google being unreachable.
const GOOGLE_TIMEOUT_MS = 10000;

// Signs up a new user. Not exposed in the GraphQL schema: only the OAuth callback below creates
// accounts.
const createUser = async (args: {
  username: string;
  email?: string | null;
  external_id?: string | null;
}) => {
  const data = await callHasuraAsAdmin<{
    insert_users_one: {
      id: string;
      username: string;
      email: string | null;
      external_id: string | null;
    };
  }>(
    `
      mutation CreateUser($username: String!, $email: String, $external_id: String) {
        insert_users_one(object: {
          username: $username,
          email: $email,
          external_id: $external_id
        }) {
          id
          username
          email
          external_id
        }
      }
    `,
    args
  );

  return data.insert_users_one;
};

// Holds the browser's half of the sign-in state (see signInState.ts) until Google redirects back.
const SIGN_IN_COOKIE = 'rsvp_sign_in';

const signInCookieOptions = (): CookieOptions => ({
  httpOnly: true,
  // Lax, not Strict: the callback is reached by a redirect from Google's site.
  sameSite: 'lax',
  secure: /^https:/i.test(process.env.GOOGLE_REDIRECT_URI!),
  path: '/auth/google',
});

// The value of the sign-in cookie. Two cookies with that name are treated as none, since there is
// no telling which one this API set.
const readSignInCookie = (req: Request): string | undefined => {
  const values = (req.headers.cookie ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${SIGN_IN_COOKIE}=`))
    .map((pair) => pair.slice(SIGN_IN_COOKIE.length + 1));
  return values.length === 1 ? values[0] : undefined;
};

router.get('/auth/google', (req, res) => {
  const codeChallenge = req.query.code_challenge;
  if (!isCodeChallenge(codeChallenge)) {
    throw new HttpError(400, 'Missing or invalid code_challenge');
  }

  const { state, browserKey } = createSignInState(codeChallenge);
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    response_type: 'code',
    redirect_uri: process.env.GOOGLE_REDIRECT_URI!,
    scope: 'openid email profile',
    // Without it, Google may sign in the last person who used this browser without asking.
    prompt: 'select_account',
    state,
  });

  res.cookie(SIGN_IN_COOKIE, browserKey, {
    ...signInCookieOptions(),
    maxAge: SIGN_IN_TTL_SECONDS * 1000,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

// A trimmed string, or '' for anything that isn't one.
const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

// Builds the account from Google's userinfo claims. Only `sub` is always there: Google may leave
// out the names and the email.
const accountFromProfile = (profile: Record<string, unknown>) => {
  const external_id = clean(profile.sub);
  const email = clean(profile.email);
  const username =
    [clean(profile.given_name), clean(profile.family_name)].filter(Boolean).join(' ') ||
    clean(profile.name) ||
    email.split('@')[0] ||
    email;
  // Logged, so the messages carry no personal data.
  if (!external_id) throw new Error('the profile has no account id');
  if (!username) throw new Error('the profile has no name or email');
  return { external_id, username, email: email || null };
};

// Why a sign-in failed, as the web app is told. Its values are part of the API (see README.md).
type FailureReason = 'cancelled' | 'expired' | 'unavailable' | 'failed';

// A failed sign-in. The web app gets only `reason`; the message and the cause are logged.
class SignInError extends RequestError {
  constructor(
    readonly reason: FailureReason,
    message: string,
    cause?: unknown
  ) {
    super(message, cause);
  }
}

// Runs one step of the sign-in flow that depends on Google or Hasura.
const step = async <T>(work: () => Promise<T>, message: string): Promise<T> => {
  try {
    return await work();
  } catch (err) {
    throw new SignInError('unavailable', message, err);
  }
};

// Sends the browser back to the web app. The result goes in the fragment, which browsers don't send
// to servers. Nothing here comes from the request, so there is no open redirect.
const returnToWebApp = (res: Response, result: { code: string } | { error: FailureReason }) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.location(`${getWebAppUrl().url}/auth/callback#${new URLSearchParams(result)}`);
  // Not res.redirect(), which would repeat the URL in the body.
  res.status(302).end();
};

const returnFailure: ErrorRequestHandler = (err, req, res, next) => {
  logFailure(req, err);
  if (res.headersSent) return next(err);
  returnToWebApp(res, { error: err instanceof SignInError ? err.reason : 'failed' });
};

router.get(
  '/auth/google/callback',
  asyncHandler(async (req, res) => {
    const codeChallenge = readSignInState(req.query.state, readSignInCookie(req));
    if (codeChallenge === undefined) {
      throw new SignInError('expired', 'Invalid or expired sign-in state');
    }
    // One attempt per cookie, whatever the outcome.
    res.clearCookie(SIGN_IN_COOKIE, signInCookieOptions());

    if (req.query.error !== undefined) {
      const reason = req.query.error === 'access_denied' ? 'cancelled' : 'failed';
      throw new SignInError(reason, 'Sign-in was not completed');
    }
    const code = req.query.code;
    if (typeof code !== 'string' || !code) {
      throw new SignInError('failed', 'Missing authorization code');
    }

    const tokenRes = await axios
      .post(
        'https://oauth2.googleapis.com/token',
        new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID!,
          client_secret: process.env.GOOGLE_CLIENT_SECRET!,
          redirect_uri: process.env.GOOGLE_REDIRECT_URI!,
          code,
          grant_type: 'authorization_code',
        }),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: GOOGLE_TIMEOUT_MS,
        }
      )
      .catch((err) => {
        // A 400 answer, or an invalid_grant error with any status, means a bad, expired or reused
        // code: the client's fault. Everything else (401 invalid_client for a bad or expired
        // client secret, 429 throttling, 5xx, network) is a server-side or upstream failure.
        const response = axios.isAxiosError(err) ? err.response : undefined;
        throw response?.status === 400 || response?.data?.error === 'invalid_grant'
          ? new SignInError('expired', 'Invalid or expired authorization code', err)
          : new SignInError('unavailable', 'Could not reach Google sign-in', err);
      });

    const account = await step(async () => {
      const userRes = await axios.get('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokenRes.data.access_token}` },
        timeout: GOOGLE_TIMEOUT_MS,
      });
      return accountFromProfile(userRes.data);
    }, 'Could not read the Google profile');

    // Sign-in runs before the caller has a JWT, so this flow is the only one that uses Hasura's
    // admin access.
    const userResult = await step(
      () =>
        callHasuraAsAdmin<{ users: SignedInUser[] }>(
          `
            query GetUserByExternalId($external_id: String!) {
              users(where: { external_id: { _eq: $external_id } }) {
                id
                email
                username
              }
            }
          `,
          { external_id: account.external_id }
        ),
      'Could not look up the user account'
    );
    let user = userResult.users[0];

    if (!user) {
      user = await step(() => createUser(account), 'Could not create the user account');
    }

    returnToWebApp(res, { code: createSignInCode({ user, codeChallenge }) });
  }),
  returnFailure
);

const createAccessToken = (user: SignedInUser) =>
  jwt.sign(
    {
      sub: user.id,
      email: user.email || user.username,
      'https://hasura.io/jwt/claims': {
        'x-hasura-default-role': 'user',
        'x-hasura-allowed-roles': ['user'],
        'x-hasura-user-id': user.id,
      },
    },
    process.env.JWT_SECRET!,
    { expiresIn: '1h' }
  );

// On every answer, errors included: only pages of the web app may read it. No cookies are involved,
// so Access-Control-Allow-Credentials is left out.
router.use('/auth/token', (req, res, next) => {
  const { origin } = getWebAppUrl();
  res.set('Cache-Control', 'no-store');
  res.vary('Origin');
  if (req.headers.origin === origin) res.set('Access-Control-Allow-Origin', origin);
  next();
});

// The preflight that browsers send first, because the body is JSON.
router.options('/auth/token', (_req, res) => {
  res.set({
    'Access-Control-Allow-Methods': 'POST',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.status(204).end();
});

const invalidExchange = (status: number, cause?: unknown) =>
  new HttpError(status, 'Invalid sign-in code request', cause);

const parseJson = json({ limit: '1kb' });

const readExchangeBody: RequestHandler = (req, res, next) => {
  if (!req.is('application/json')) return next(invalidExchange(415));
  // The parser's messages quote the body, so only the kind of error is kept.
  parseJson(req, res, (err) => next(err && invalidExchange(err.status, err.type)));
};

router.post('/auth/token', readExchangeBody, (req, res) => {
  const { code, code_verifier: verifier } = req.body;
  if (typeof code !== 'string' || !code) throw invalidExchange(400);

  // Presenting a code spends it, even when the verifier turns out to be wrong or malformed.
  const signIn = takeSignIn(code);
  if (!isCodeVerifier(verifier)) throw invalidExchange(400);
  if (!signIn || !matchesChallenge(verifier, signIn.codeChallenge)) {
    throw new HttpError(400, 'Invalid or expired sign-in code');
  }
  res.json({ token: createAccessToken(signIn.user) });
});

router.use(errorHandler);

export default router;
