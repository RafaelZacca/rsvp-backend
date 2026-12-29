import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { isSignInState } from './signInState';

/**
 * Builds the GraphQL context for a request. A valid Bearer token gives the decoded claims and
 * the token itself: resolvers forward the token to Hasura, which runs the query under the
 * caller's role. A missing or invalid token, or a sign-in state sent as one, gives an empty
 * context.
 */
export function buildContext({ req }: { req: Pick<Request, 'headers'> }) {
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '');

  if (!token) return {};

  try {
    const user = jwt.verify(token, process.env.JWT_SECRET!);
    if (isSignInState(user)) return {};
    return { user, token };
  } catch {
    return {}; // invalid token, no user
  }
}
