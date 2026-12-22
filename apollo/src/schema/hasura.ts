import { ApolloError, AuthenticationError, UserInputError } from 'apollo-server';
import fetch from 'cross-fetch';
import { ResolverContext } from './ownership';

type HasuraError = { message?: string; extensions?: { code?: string } };

const fail = (detail: unknown): never => {
  console.error('Hasura response error:', JSON.stringify(detail, null, 2));
  throw new Error('Hasura request failed');
};

// Sends a query to Hasura with the given auth headers and returns its `data`. Hasura errors
// become GraphQL errors with a stable code, so callers never read `data` from a failed response.
const send = async <T>(
  headers: Record<string, string>,
  query: string,
  variables?: Record<string, unknown>
): Promise<T> => {
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(process.env.HASURA_GRAPHQL_ENDPOINT!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    // Network failure (Hasura down, DNS). The message names the internal endpoint, so it is
    // only logged.
    return fail({ error: err instanceof Error ? err.message : String(err) });
  }

  let json: { data?: T | null; errors?: HasuraError[] };
  try {
    json = await res.json();
  } catch {
    return fail({ status: res.status, error: 'response body is not JSON' });
  }

  if (json?.errors?.length) {
    const [error] = json.errors;
    switch (error.extensions?.code) {
      case 'data-exception':
        // Postgres input errors, e.g. `invalid input syntax for type uuid: "abc"`.
        throw new UserInputError(error.message ?? 'Invalid input');
      case 'constraint-violation':
        // A NOT NULL column left without a value is bad input, not a conflict.
        if (error.message?.startsWith('Not-NULL violation')) {
          const column = /column "([^"]+)"/.exec(error.message)?.[1];
          throw new UserInputError(
            column ? `${column} cannot be null` : 'A required value is missing'
          );
        }
        throw new ApolloError('Conflicts with existing data', 'CONFLICT');
      case 'invalid-jwt':
      case 'jwt-invalid-claims':
        // Apollo verified the token already, so this means it expired in between, or Hasura's
        // HASURA_GRAPHQL_JWT_SECRET key does not match JWT_SECRET. Log it so the cause is visible.
        console.error('Hasura rejected the JWT:', JSON.stringify(json, null, 2));
        throw new AuthenticationError('Not authenticated');
      default:
        return fail(json);
    }
  }

  if (!json?.data) return fail(json);

  return json.data;
};

// Runs a query as the signed-in caller: forwards their JWT, so Hasura applies the `user` role's
// permissions (hasura/metadata/databases/default/tables). Every GraphQL resolver uses this.
export const callHasura = async <T>(
  context: ResolverContext,
  query: string,
  variables?: Record<string, unknown>
): Promise<T> => {
  if (!context.token) throw new AuthenticationError('Not authenticated');
  return send<T>({ Authorization: `Bearer ${context.token}` }, query, variables);
};

// Admin access, for the sign-in flow in auth.ts only: it runs before the caller has a JWT and
// must find or create the account by external_id.
export const callHasuraAsAdmin = async <T>(
  query: string,
  variables?: Record<string, unknown>
): Promise<T> => {
  const secret = process.env.HASURA_GRAPHQL_ADMIN_SECRET;
  if (!secret) return fail({ error: 'HASURA_GRAPHQL_ADMIN_SECRET is not set' });
  return send<T>({ 'x-hasura-admin-secret': secret }, query, variables);
};
