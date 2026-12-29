import { CookieOptions, Request, Router } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { callHasuraAsAdmin } from './schema/hasura';
import { HttpError, asyncHandler, errorHandler } from './http';
import { SIGN_IN_TTL_SECONDS, createSignInState, isValidSignInState } from './signInState';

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
  const { state, browserKey } = createSignInState();
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    response_type: 'code',
    redirect_uri: process.env.GOOGLE_REDIRECT_URI!,
    scope: 'openid email profile',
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

// Runs one step of the sign-in flow. If it fails, the client gets `status` and `message`, and
// the cause is only logged (see errorHandler).
const step = async <T>(work: () => Promise<T>, status: number, message: string): Promise<T> => {
  try {
    return await work();
  } catch (err) {
    throw new HttpError(status, message, err);
  }
};

router.get(
  '/auth/google/callback',
  asyncHandler(async (req, res) => {
    if (!isValidSignInState(req.query.state, readSignInCookie(req))) {
      throw new HttpError(400, 'Invalid or expired sign-in state');
    }
    // One attempt per cookie, whatever the outcome.
    res.clearCookie(SIGN_IN_COOKIE, signInCookieOptions());

    if (req.query.error !== undefined) {
      throw new HttpError(400, 'Sign-in was not completed');
    }
    const code = req.query.code;
    if (typeof code !== 'string' || !code) {
      throw new HttpError(400, 'Missing authorization code');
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
          ? new HttpError(400, 'Invalid or expired authorization code', err)
          : new HttpError(502, 'Could not reach Google sign-in', err);
      });

    const account = await step(
      async () => {
        const userRes = await axios.get('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokenRes.data.access_token}` },
          timeout: GOOGLE_TIMEOUT_MS,
        });
        return accountFromProfile(userRes.data);
      },
      502,
      'Could not read the Google profile'
    );

    // Sign-in runs before the caller has a JWT, so this flow is the only one that uses Hasura's
    // admin access.
    const userResult = await step(
      () =>
        callHasuraAsAdmin<{ users: { id: string; email: string | null; username: string }[] }>(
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
      502,
      'Could not look up the user account'
    );
    let user = userResult.users[0];

    if (!user) {
      user = await step(() => createUser(account), 502, 'Could not create the user account');
    }

    const customJwt = jwt.sign(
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

    res.json({ token: customJwt });
  })
);

router.use(errorHandler);

export default router;
