// Resolver contexts with the claim shape the OAuth callback signs (see auth.ts).
export const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const UNKNOWN = '00000000-0000-4000-8000-000000000000';

export const as = (id: string) => ({
  user: { sub: id, 'https://hasura.io/jwt/claims': { 'x-hasura-user-id': id } },
});

export const asA = as(A);
export const asB = as(B);

// assert.rejects validator that checks the GraphQL error code.
export const withCode = (code: string, message?: RegExp) => (err: any) => {
  if (err?.extensions?.code !== code) {
    throw new Error(`expected ${code}, got ${err?.extensions?.code}: ${err?.message}`);
  }
  if (message && !message.test(err.message)) {
    throw new Error(`message ${JSON.stringify(err.message)} does not match ${message}`);
  }
  return true;
};
