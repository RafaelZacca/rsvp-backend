import { ApolloError, AuthenticationError, ForbiddenError, UserInputError } from 'apollo-server';

// GraphQL context built in server.ts: `user` is the verified JWT payload (claims signed in auth.ts)
// and is absent without a valid token. Claim values stay `unknown` until checked. `token` is the
// same JWT, as sent by the client; callHasura forwards it to Hasura.
export type ResolverContext = {
  user?: {
    [claim: string]: unknown;
    'https://hasura.io/jwt/claims'?: { 'x-hasura-user-id'?: unknown };
  };
  token?: string;
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The caller's id is always the verified JWT's Hasura user id claim, never a client argument.
export const getCallerId = (context: ResolverContext | undefined): string => {
  if (!context?.user) throw new AuthenticationError('Not authenticated');

  const id = context.user['https://hasura.io/jwt/claims']?.['x-hasura-user-id'];
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new AuthenticationError('User ID missing in JWT');
  }

  return id.toLowerCase();
};

export const assertUuid = (value: unknown, argName: string): void => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new UserInputError(`${argName} must be a UUID`);
  }
};

// Optional GraphQL arguments for NOT NULL columns: leaving one out keeps the stored value, but an
// explicit null is rejected before it reaches Hasura.
export const assertNotNull = (args: Record<string, unknown>, fields: string[]): void => {
  for (const field of fields) {
    if (field in args && args[field] === null) {
      throw new UserInputError(`${field} cannot be null`);
    }
  }
};

export const assertOwner = (ownerId: string, callerId: string, message: string): void => {
  if (ownerId.toLowerCase() !== callerId.toLowerCase()) throw new ForbiddenError(message);
};

export const notFound = (entity: string) => new ApolloError(`${entity} not found`, 'NOT_FOUND');

export const conflict = (message: string) => new ApolloError(message, 'CONFLICT');

export const countPhrase = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// Throws CONFLICT when a record about to be deleted is still referenced, e.g.
// "Event still has 1 RSVP; delete it first" or "User still has 2 events and 1 RSVP; ...".
export const assertNotReferenced = (entity: string, references: [number, string][]): void => {
  const present = references.filter(([count]) => count > 0);
  if (present.length === 0) return;

  const total = present.reduce((sum, [count]) => sum + count, 0);
  const phrases = present.map(([count, noun]) => countPhrase(count, noun)).join(' and ');
  throw conflict(`${entity} still has ${phrases}; delete ${total === 1 ? 'it' : 'them'} first`);
};

export const qaUncovered = (value: number): string => {
  if (value > 10) {
    return 'big';
  }
  if (value < 0) {
    return 'negative';
  }
  return 'small';
};
