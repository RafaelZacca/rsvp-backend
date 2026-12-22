import { ApolloError } from 'apollo-server';

// Resolver contexts with the claim shape the OAuth callback signs (see auth.ts).
export const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const UNKNOWN = '00000000-0000-4000-8000-000000000000';

// Stand-in for the JWT the client sent. The Hasura stub does not verify it, so an opaque string
// per user is enough to check which token a request forwarded.
export const tokenOf = (id: string) => `token-${id}`;

export const as = (id: string) => ({
  user: { sub: id, 'https://hasura.io/jwt/claims': { 'x-hasura-user-id': id } },
  token: tokenOf(id),
});

export const asA = as(A);
export const asB = as(B);

// assert.rejects validator that checks the GraphQL error code.
export const withCode = (code: string, message?: RegExp) => (err: unknown) => {
  if (!(err instanceof ApolloError) || err.extensions.code !== code) {
    const got = err instanceof ApolloError ? err.extensions.code : undefined;
    throw new Error(
      `expected ${code}, got ${got}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (message && !message.test(err.message)) {
    throw new Error(`message ${JSON.stringify(err.message)} does not match ${message}`);
  }
  return true;
};
