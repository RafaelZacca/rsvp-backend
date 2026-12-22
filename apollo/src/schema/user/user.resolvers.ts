import { AuthenticationError } from 'apollo-server';
import fetch from 'cross-fetch';
import { callHasura } from '../hasura';
import {
  assertNotNull,
  assertNotReferenced,
  assertOwner,
  assertUuid,
  getCallerId,
  notFound,
  ResolverContext,
} from '../ownership';

// User fields the mutations select from Hasura.
type UserRow = { id: string; username: string; email: string | null; external_id: string | null };

// Internal: used by the OAuth callback to sign up a new user. Not exposed in the GraphQL schema.
export const createUser = async (
  _: unknown,
  args: { username: string; email?: string; external_id?: string }
) => {
  const data = await callHasura<{ insert_users_one: UserRow }>(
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

const REFERENCE_COUNTS = `
        events_aggregate(where: { creator_id: { _eq: $id } }) {
          aggregate {
            count
          }
        }
        rsvps_aggregate(where: { user_id: { _eq: $id } }) {
          aggregate {
            count
          }
        }`;

type Count = { aggregate: { count: number } };

// Throws NOT_FOUND or FORBIDDEN unless the account is the caller's own. With `withReferences`,
// the same lookup also returns how many events and RSVPs still reference the user.
const assertAccountOwner = async (
  id: string,
  callerId: string,
  withReferences = false
): Promise<{ events: number; rsvps: number }> => {
  const data = await callHasura<{
    users_by_pk: { id: string } | null;
    events_aggregate?: Count;
    rsvps_aggregate?: Count;
  }>(
    `
      query UserOwner($id: uuid!) {
        users_by_pk(id: $id) {
          id
        }${withReferences ? REFERENCE_COUNTS : ''}
      }
    `,
    { id }
  );

  if (!data.users_by_pk) throw notFound('User');
  assertOwner(data.users_by_pk.id, callerId, 'You can only change your own account');
  return {
    events: data.events_aggregate?.aggregate.count ?? 0,
    rsvps: data.rsvps_aggregate?.aggregate.count ?? 0,
  };
};

export const userResolvers = {
  Query: {
    users: async (_: unknown, __: unknown, context: ResolverContext) => {
      if (!context.user) throw new AuthenticationError('Not authenticated');

      const res = await fetch(process.env.HASURA_GRAPHQL_ENDPOINT!, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-hasura-admin-secret': process.env.HASURA_GRAPHQL_ADMIN_SECRET!,
        },
        body: JSON.stringify({
          query: `
            query {
              users {
                id
                username
                email
                external_id
              }
            }
          `,
        }),
      });

      const json = await res.json();

      if (!json.data || !json.data.users) {
        console.error('Hasura response error:', JSON.stringify(json, null, 2));
        throw new Error('Failed to fetch users');
      }

      return json.data.users;
    },
  },

  Mutation: {
    updateUser: async (
      _: unknown,
      args: {
        id: string;
        username?: string | null;
        email?: string | null;
      },
      context: ResolverContext
    ) => {
      const callerId = getCallerId(context);
      const { id, ...fieldsToUpdate } = args;
      assertUuid(id, 'id');
      assertNotNull(fieldsToUpdate, ['username']);

      await assertAccountOwner(id, callerId);

      const data = await callHasura<{ update_users_by_pk: UserRow | null }>(
        `
          mutation UpdateUser($id: uuid!, $_set: users_set_input!) {
            update_users_by_pk(pk_columns: { id: $id }, _set: $_set) {
              id
              username
              email
              external_id
            }
          }
        `,
        {
          id,
          _set: fieldsToUpdate,
        }
      );

      if (!data.update_users_by_pk) throw notFound('User');
      return data.update_users_by_pk;
    },

    deleteUser: async (_: unknown, args: { id: string }, context: ResolverContext) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');

      const { events, rsvps } = await assertAccountOwner(args.id, callerId, true);
      assertNotReferenced('User', [
        [events, 'event'],
        [rsvps, 'RSVP'],
      ]);

      const data = await callHasura<{ delete_users_by_pk: UserRow | null }>(
        `
          mutation DeleteUser($id: uuid!) {
            delete_users_by_pk(id: $id) {
              id
              username
              email
              external_id
            }
          }
        `,
        {
          id: args.id,
        }
      );

      if (!data.delete_users_by_pk) throw notFound('User');
      return data.delete_users_by_pk;
    },
  },
};
