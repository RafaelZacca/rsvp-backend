import { AuthenticationError } from 'apollo-server';
import fetch from 'cross-fetch';
import { callHasura } from '../hasura';
import { assertOwner, assertUuid, getCallerId, notFound } from '../ownership';

// Throws NOT_FOUND or FORBIDDEN unless the caller is the RSVP's attendee.
const assertRsvpOwner = async (id: string, callerId: string): Promise<void> => {
  const data = await callHasura<{ rsvps_by_pk: { user_id: string } | null }>(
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
    rsvps: async (_: any, __: any, context: any) => {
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
              rsvps {
                id
                user_id
                event_id
                status
              }
            }
          `,
        }),
      });

      const json = await res.json();

      if (!json.data || !json.data.rsvps) {
        console.error('Hasura response error:', JSON.stringify(json, null, 2));
        throw new Error('Failed to fetch rsvps');
      }

      return json.data.rsvps;
    },
  },

  Mutation: {
    createRsvp: async (_: any, args: { event_id: string; status: string }, context: any) => {
      const user_id = getCallerId(context);
      const { event_id, status } = args;
      assertUuid(event_id, 'event_id');

      const lookup = await callHasura<{ events_by_pk: { id: string } | null }>(
        `
          query RsvpEvent($event_id: uuid!) {
            events_by_pk(id: $event_id) {
              id
            }
          }
        `,
        { event_id }
      );
      if (!lookup.events_by_pk) throw notFound('Event');

      const data = await callHasura<{ insert_rsvps_one: any }>(
        `
          mutation CreateRsvp($user_id: uuid!, $event_id: uuid!, $status: String!) {
            insert_rsvps_one(object: {
              user_id: $user_id,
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
        { user_id, event_id, status }
      );

      return data.insert_rsvps_one;
    },

    updateRsvp: async (_: any, args: { id: string; status: string }, context: any) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');

      await assertRsvpOwner(args.id, callerId);

      const data = await callHasura<{ update_rsvps_by_pk: any }>(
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

    deleteRsvp: async (_: any, args: { id: string }, context: any) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');

      await assertRsvpOwner(args.id, callerId);

      const data = await callHasura<{ delete_rsvps_by_pk: any }>(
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
