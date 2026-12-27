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

// Throws NOT_FOUND unless the account is the caller's own (Hasura only returns the caller's row);
// the owner check backs that up. With `withReferences`, the same lookup also returns how many
// events and RSVPs still reference the user.
const assertAccountOwner = async (
  context: ResolverContext,
  id: string,
  callerId: string,
  withReferences = false
): Promise<{ events: number; rsvps: number }> => {
  const data = await callHasura<{
    users_by_pk: { id: string } | null;
    events_aggregate?: Count;
    rsvps_aggregate?: Count;
  }>(
    context,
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
      getCallerId(context);

      const data = await callHasura<{ users: UserRow[] }>(
        context,
        `
          query Users {
            users {
              id
              username
              email
              external_id
            }
          }
        `
      );

      return data.users;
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

      await assertAccountOwner(context, id, callerId);

      const data = await callHasura<{ update_users_by_pk: UserRow | null }>(
        context,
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

      const { events, rsvps } = await assertAccountOwner(context, args.id, callerId, true);
      assertNotReferenced('User', [
        [events, 'event'],
        [rsvps, 'RSVP'],
      ]);

      const data = await callHasura<{ delete_users_by_pk: UserRow | null }>(
        context,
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
