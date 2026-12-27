import { Router } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { callHasuraAsAdmin } from './schema/hasura';
import { HttpError, asyncHandler, errorHandler } from './http';

dotenv.config();

const router = Router();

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

router.get('/auth/microsoft', (req, res) => {
  const params = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID!,
    response_type: 'code',
    redirect_uri: process.env.MICROSOFT_REDIRECT_URI!,
    response_mode: 'query',
    scope: 'openid profile email User.Read',
  });

  res.redirect(`https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params}`);
});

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
  '/auth/microsoft/callback',
  asyncHandler(async (req, res) => {
    const code = req.query.code;
    if (typeof code !== 'string' || !code) {
      throw new HttpError(400, 'Missing authorization code');
    }

    const tokenRes = await axios
      .post(
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        new URLSearchParams({
          client_id: process.env.MICROSOFT_CLIENT_ID!,
          client_secret: process.env.MICROSOFT_CLIENT_SECRET!,
          redirect_uri: process.env.MICROSOFT_REDIRECT_URI!,
          code,
          grant_type: 'authorization_code',
        }),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }
      )
      .catch((err) => {
        // A 400 answer, or an invalid_grant error with any status, means a bad, expired or reused
        // code: the client's fault. Everything else (401 invalid_client for a bad or expired
        // client secret, 429 throttling, 5xx, network) is a server-side or upstream failure.
        const response = axios.isAxiosError(err) ? err.response : undefined;
        throw response?.status === 400 || response?.data?.error === 'invalid_grant'
          ? new HttpError(400, 'Invalid or expired authorization code', err)
          : new HttpError(502, 'Could not reach Microsoft sign-in', err);
      });

    const accessToken = tokenRes.data.access_token;

    const userRes = await step(
      () =>
        axios.get('https://graph.microsoft.com/v1.0/me', {
          headers: { Authorization: `Bearer ${accessToken}` },
        }),
      502,
      'Could not read the Microsoft profile'
    );

    const msUser = userRes.data;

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
          { external_id: msUser.id }
        ),
      502,
      'Could not look up the user account'
    );
    let user = userResult.users[0];

    if (!user) {
      user = await step(
        () =>
          createUser({
            username: msUser.displayName || msUser.userPrincipalName,
            email: msUser.mail || msUser.userPrincipalName,
            external_id: msUser.id,
          }),
        502,
        'Could not create the user account'
      );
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
