import { ApolloError, UserInputError } from 'apollo-server';
import fetch from 'cross-fetch';

type HasuraError = { message?: string; extensions?: { code?: string } };

const fail = (detail: unknown): never => {
  console.error('Hasura response error:', JSON.stringify(detail, null, 2));
  throw new Error('Hasura request failed');
};

// Sends a query to Hasura with the admin secret and returns its `data`. Hasura errors become
// GraphQL errors with a stable code, so callers never read `data` from a failed response.
export const callHasura = async <T>(
  query: string,
  variables?: Record<string, unknown>
): Promise<T> => {
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(process.env.HASURA_GRAPHQL_ENDPOINT!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hasura-admin-secret': process.env.HASURA_GRAPHQL_ADMIN_SECRET!,
      },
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
      default:
        return fail(json);
    }
  }

  if (!json?.data) return fail(json);

  return json.data;
};
