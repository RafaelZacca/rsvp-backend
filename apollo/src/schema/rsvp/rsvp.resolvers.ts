import { UserInputError } from 'apollo-server';
import { callHasura } from '../hasura';
import { assertOwner, assertUuid, getCallerId, notFound, ResolverContext } from '../ownership';

// RSVP fields the mutations select from Hasura.
type RsvpRow = { id: string; user_id: string; event_id: string; status: string };

// The answers a user can give. The database also allows `pending` (not answered yet), which users
// cannot set. Hasura checks the same list (hasura/metadata, public_rsvps.yaml).
const ANSWERS = ['accepted', 'declined', 'maybe'];

const assertAnswer = (status: string): void => {
  if (!ANSWERS.includes(status)) {
    throw new UserInputError(`status must be one of: ${ANSWERS.join(', ')}`);
  }
};

// Throws NOT_FOUND or FORBIDDEN unless the caller is the RSVP's attendee.
const assertRsvpOwner = async (
  context: ResolverContext,
  id: string,
  callerId: string
): Promise<void> => {
  const data = await callHasura<{ rsvps_by_pk: { user_id: string } | null }>(
    context,
    `
      query RsvpOwner($id: uuid!) {
        rsvps_by_pk(id: $id) {
          user_id
        }
      }
    `,
    { id }
  );

  if (!data.rsvps_by_pk) throw notFound('RSVP');
  assertOwner(data.rsvps_by_pk.user_id, callerId, 'Only the attendee can change this RSVP');
};

export const rsvpResolvers = {
  Query: {
    rsvps: async (_: unknown, __: unknown, context: ResolverContext) => {
      getCallerId(context);

      const data = await callHasura<{ rsvps: RsvpRow[] }>(
        context,
        `
          query Rsvps {
            rsvps {
              id
              user_id
              event_id
              status
            }
          }
        `
      );

      return data.rsvps;
    },
  },

  Mutation: {
    createRsvp: async (
      _: unknown,
      args: { event_id: string; status: string },
      context: ResolverContext
    ) => {
      // Hasura sets user_id from the caller's token (column preset).
      const callerId = getCallerId(context);
      const { event_id, status } = args;
      assertUuid(event_id, 'event_id');
      assertAnswer(status);

      const lookup = await callHasura<{ events_by_pk: { creator_id: string } | null }>(
        context,
        `
          query RsvpEvent($event_id: uuid!) {
            events_by_pk(id: $event_id) {
              creator_id
            }
          }
        `,
        { event_id }
      );
      if (!lookup.events_by_pk) throw notFound('Event');
      if (lookup.events_by_pk.creator_id.toLowerCase() === callerId) {
        throw new UserInputError('You are the host of this event, so you cannot RSVP to it');
      }

      // A second RSVP to the same event breaks the unique constraint, which callHasura turns into
      // CONFLICT. Checking first would not cover simultaneous requests.
      const data = await callHasura<{ insert_rsvps_one: RsvpRow }>(
        context,
        `
          mutation CreateRsvp($event_id: uuid!, $status: String!) {
            insert_rsvps_one(object: {
              event_id: $event_id,
              status: $status
            }) {
              id
              user_id
              event_id
              status
            }
          }
        `,
        { event_id, status }
      );

      return data.insert_rsvps_one;
    },

    updateRsvp: async (
      _: unknown,
      args: { id: string; status: string },
      context: ResolverContext
    ) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');
      assertAnswer(args.status);

      await assertRsvpOwner(context, args.id, callerId);

      const data = await callHasura<{ update_rsvps_by_pk: RsvpRow | null }>(
        context,
        `
          mutation UpdateRsvp($id: uuid!, $status: String!) {
            update_rsvps_by_pk(pk_columns: { id: $id }, _set: { status: $status }) {
              id
              user_id
              event_id
              status
            }
          }
        `,
        { id: args.id, status: args.status }
      );

      if (!data.update_rsvps_by_pk) throw notFound('RSVP');
      return data.update_rsvps_by_pk;
    },

    deleteRsvp: async (_: unknown, args: { id: string }, context: ResolverContext) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');

      await assertRsvpOwner(context, args.id, callerId);

      const data = await callHasura<{ delete_rsvps_by_pk: RsvpRow | null }>(
        context,
        `
          mutation DeleteRsvp($id: uuid!) {
            delete_rsvps_by_pk(id: $id) {
              id
              user_id
              event_id
              status
            }
          }
        `,
        { id: args.id }
      );

      if (!data.delete_rsvps_by_pk) throw notFound('RSVP');
      return data.delete_rsvps_by_pk;
    },
  },
};
