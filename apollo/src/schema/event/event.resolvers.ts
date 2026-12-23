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

// Event fields the mutations select from Hasura.
type EventRow = {
  id: string;
  title: string;
  description: string | null;
  date: string;
  location: string | null;
};

const RSVP_COUNT = `
        rsvps_aggregate(where: { event_id: { _eq: $id } }) {
          aggregate {
            count
          }
        }`;

// Throws NOT_FOUND or FORBIDDEN unless the caller created the event. With `withRsvpCount`, the
// same lookup also returns how many RSVPs still reference the event (0 otherwise).
const assertEventOwner = async (
  context: ResolverContext,
  id: string,
  callerId: string,
  withRsvpCount = false
): Promise<number> => {
  const data = await callHasura<{
    events_by_pk: { creator_id: string } | null;
    rsvps_aggregate?: { aggregate: { count: number } };
  }>(
    context,
    `
      query EventOwner($id: uuid!) {
        events_by_pk(id: $id) {
          creator_id
        }${withRsvpCount ? RSVP_COUNT : ''}
      }
    `,
    { id }
  );

  if (!data.events_by_pk) throw notFound('Event');
  assertOwner(
    data.events_by_pk.creator_id,
    callerId,
    'Only the event creator can change this event'
  );
  return data.rsvps_aggregate?.aggregate.count ?? 0;
};

export const eventResolvers = {
  Query: {
    events: async (_: unknown, __: unknown, context: ResolverContext) => {
      getCallerId(context);

      const data = await callHasura<{ events: EventRow[] }>(
        context,
        `
          query Events {
            events {
              id
              title
              description
              date
              location
            }
          }
        `
      );

      return data.events;
    },
  },

  Mutation: {
    createEvent: async (
      _: unknown,
      args: {
        title: string;
        description?: string | null;
        date: string;
        location?: string | null;
      },
      context: ResolverContext
    ) => {
      // Hasura sets creator_id from the caller's token (column preset).
      getCallerId(context);

      const data = await callHasura<{ insert_events_one: EventRow }>(
        context,
        `
          mutation CreateEvent($title: String!, $description: String, $date: timestamptz!, $location: String) {
            insert_events_one(object: {
              title: $title,
              description: $description,
              date: $date,
              location: $location
            }) {
              id
              title
              description
              date
              location
            }
          }
        `,
        args
      );

      return data.insert_events_one;
    },

    updateEvent: async (
      _: unknown,
      args: {
        id: string;
        title?: string | null;
        description?: string | null;
        date?: string | null;
        location?: string | null;
      },
      context: ResolverContext
    ) => {
      const callerId = getCallerId(context);
      const { id, ..._set } = args;
      assertUuid(id, 'id');
      assertNotNull(_set, ['title', 'date']);

      await assertEventOwner(context, id, callerId);

      const data = await callHasura<{ update_events_by_pk: EventRow | null }>(
        context,
        `
          mutation UpdateEvent($id: uuid!, $_set: events_set_input!) {
            update_events_by_pk(pk_columns: { id: $id }, _set: $_set) {
              id
              title
              description
              date
              location
            }
          }
        `,
        { id, _set }
      );

      if (!data.update_events_by_pk) throw notFound('Event');
      return data.update_events_by_pk;
    },

    deleteEvent: async (_: unknown, args: { id: string }, context: ResolverContext) => {
      const callerId = getCallerId(context);
      assertUuid(args.id, 'id');

      const rsvpCount = await assertEventOwner(context, args.id, callerId, true);
      assertNotReferenced('Event', [[rsvpCount, 'RSVP']]);

      const data = await callHasura<{ delete_events_by_pk: Pick<EventRow, 'id' | 'title'> | null }>(
        context,
        `
          mutation DeleteEvent($id: uuid!) {
            delete_events_by_pk(id: $id) {
              id
              title
            }
          }
        `,
        { id: args.id }
      );

      if (!data.delete_events_by_pk) throw notFound('Event');
      return data.delete_events_by_pk;
    },
  },
};
