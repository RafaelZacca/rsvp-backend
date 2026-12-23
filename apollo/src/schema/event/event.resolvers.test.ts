import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { eventResolvers } from './event.resolvers';
import { HasuraRequest, HasuraStub, hasuraError, startHasuraStub } from '../../test/hasuraStub';
import { A, UNKNOWN, asA, asB, tokenOf, withCode } from '../../test/contexts';

const EA = 'eeeeeeee-0000-4000-8000-00000000000a';
const row = {
  id: EA,
  title: 'x',
  description: null,
  date: '2026-01-01T00:00:00+00:00',
  location: null,
};

const { events } = eventResolvers.Query;
const { createEvent, updateEvent, deleteEvent } = eventResolvers.Mutation;

describe('event resolvers', () => {
  let hasura: HasuraStub;
  // Lookup result for EA; null means it does not exist.
  let owner: string | null;
  let rsvpCount: number;
  let mutationResult: object | null;

  const mutations = () =>
    hasura.requests.filter((r) => /(insert|update|delete)_events/.test(r.query));

  // Answers like Hasura would for the current owner, RSVP count and mutation result. A set
  // `failure` is returned for every request instead.
  let failure: object | null;
  const responder = (body: HasuraRequest) => {
    if (failure) return failure;
    if (body.query.includes('insert_events_one')) return { data: { insert_events_one: row } };
    if (body.query.includes('update_events_by_pk'))
      return { data: { update_events_by_pk: mutationResult } };
    if (body.query.includes('delete_events_by_pk'))
      return { data: { delete_events_by_pk: mutationResult } };
    if (body.query.includes('events_by_pk')) {
      const data: Record<string, unknown> = {
        events_by_pk: owner ? { creator_id: owner } : null,
      };
      if (body.query.includes('rsvps_aggregate'))
        data.rsvps_aggregate = { aggregate: { count: rsvpCount } };
      return { data };
    }
    if (body.query.includes('events {')) return { data: { events: [row] } };
    return { errors: [{ message: 'unexpected query' }] };
  };

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    hasura.respond(responder);
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    hasura.headers.length = 0;
    owner = A;
    rsvpCount = 0;
    mutationResult = row;
    failure = null;
  });

  after(async () => {
    await hasura.close();
  });

  test('the creator can update and delete their event (AC1)', async () => {
    const updated = await updateEvent(null, { id: EA, title: 'x' }, asA);
    assert.deepEqual(updated, row);
    assert.deepEqual(mutations()[0].variables, { id: EA, _set: { title: 'x' } });

    hasura.requests.length = 0;
    const deleted = await deleteEvent(null, { id: EA }, asA);
    assert.deepEqual(deleted, row);
    assert.equal(hasura.requests.length, 2);
    assert.match(hasura.requests[0].query, /rsvps_aggregate/);
    assert.match(hasura.requests[1].query, /delete_events_by_pk/);
  });

  test('another user gets FORBIDDEN and no mutation is sent (AC2)', async () => {
    await assert.rejects(updateEvent(null, { id: EA, title: 'x' }, asB), withCode('FORBIDDEN'));
    await assert.rejects(deleteEvent(null, { id: EA }, asB), withCode('FORBIDDEN'));
    assert.equal(mutations().length, 0);
  });

  test('an unknown id gives NOT_FOUND (AC11)', async () => {
    owner = null;
    await assert.rejects(
      updateEvent(null, { id: UNKNOWN, title: 'x' }, asA),
      withCode('NOT_FOUND')
    );
    await assert.rejects(deleteEvent(null, { id: UNKNOWN }, asA), withCode('NOT_FOUND'));
    assert.equal(mutations().length, 0);
  });

  test('a row deleted between lookup and mutation gives NOT_FOUND (AC11)', async () => {
    mutationResult = null;
    await assert.rejects(updateEvent(null, { id: EA, title: 'x' }, asA), withCode('NOT_FOUND'));
    await assert.rejects(deleteEvent(null, { id: EA }, asA), withCode('NOT_FOUND'));
  });

  test('a malformed id gives BAD_USER_INPUT without calling Hasura (AC11)', async () => {
    await assert.rejects(
      updateEvent(null, { id: 'abc', title: 'x' }, asA),
      withCode('BAD_USER_INPUT')
    );
    await assert.rejects(deleteEvent(null, { id: 'abc' }, asA), withCode('BAD_USER_INPUT'));
    assert.equal(hasura.requests.length, 0);
  });

  test('deleting an event with RSVPs gives CONFLICT and sends no delete (AC12)', async () => {
    rsvpCount = 2;
    await assert.rejects(
      deleteEvent(null, { id: EA }, asA),
      withCode('CONFLICT', /^Event still has 2 RSVPs; delete them first$/)
    );
    rsvpCount = 1;
    await assert.rejects(
      deleteEvent(null, { id: EA }, asA),
      withCode('CONFLICT', /^Event still has 1 RSVP; delete it first$/)
    );
    assert.equal(mutations().length, 0);
  });

  test('an explicit null for title or date gives BAD_USER_INPUT without calling Hasura', async () => {
    await assert.rejects(
      updateEvent(null, { id: EA, title: null }, asA),
      withCode('BAD_USER_INPUT', /^title cannot be null$/)
    );
    await assert.rejects(
      updateEvent(null, { id: EA, date: null }, asA),
      withCode('BAD_USER_INPUT', /^date cannot be null$/)
    );
    assert.equal(hasura.requests.length, 0);
  });

  test('an explicit null for an optional column is passed through to clear it', async () => {
    await updateEvent(null, { id: EA, description: null, location: null }, asA);
    assert.deepEqual(mutations()[0].variables, {
      id: EA,
      _set: { description: null, location: null },
    });
  });

  test('no or invalid token gives UNAUTHENTICATED without calling Hasura (AC13)', async () => {
    const noClaim = { user: { sub: 'qa' } };
    for (const context of [{}, noClaim]) {
      await assert.rejects(
        createEvent(null, { title: 't', date: '2026-01-01' }, context),
        withCode('UNAUTHENTICATED')
      );
      await assert.rejects(
        updateEvent(null, { id: EA, title: 'x' }, context),
        withCode('UNAUTHENTICATED')
      );
      await assert.rejects(deleteEvent(null, { id: EA }, context), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });

  test("createEvent sends no creator_id: Hasura presets it from the caller's token", async () => {
    const created = await createEvent(null, { title: 't', date: '2026-01-01' }, asA);

    assert.deepEqual(created, row);
    assert.equal(hasura.requests.length, 1);
    assert.doesNotMatch(hasura.requests[0].query, /creator_id/);
    assert.deepEqual(hasura.requests[0].variables, { title: 't', date: '2026-01-01' });
    assert.equal(hasura.headers[0].authorization, `Bearer ${tokenOf(A)}`);
  });

  test('createEvent passes an explicit null description and location through', async () => {
    const created = await createEvent(
      null,
      { title: 't', date: '2026-01-01', description: null, location: null },
      asA
    );

    assert.deepEqual(created, row);
    assert.deepEqual(mutations()[0].variables, {
      title: 't',
      date: '2026-01-01',
      description: null,
      location: null,
    });
  });

  test('events returns the rows Hasura returns for the caller', async () => {
    const result = await events(null, {}, asA);

    assert.deepEqual(result, [row]);
    assert.equal(hasura.requests.length, 1);
    assert.match(
      hasura.requests[0].query,
      /events \{\s+id\s+title\s+description\s+date\s+location\s+\}/
    );
  });

  test('events without a token or user id claim gives UNAUTHENTICATED without calling Hasura', async () => {
    for (const context of [{}, { user: { sub: 'qa' }, token: 'token-qa' }]) {
      await assert.rejects(events(null, {}, context), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });

  test('a Hasura error on events goes through the shared error mapping', async () => {
    failure = hasuraError('invalid-jwt', 'Could not verify JWT: JWTExpired');
    const logged = mock.method(console, 'error', () => {});
    try {
      await assert.rejects(events(null, {}, asA), withCode('UNAUTHENTICATED'));
    } finally {
      logged.mock.restore();
    }
  });

  test("every query and mutation forwards the caller's JWT and no admin secret", async () => {
    await events(null, {}, asA);
    await createEvent(null, { title: 't', date: '2026-01-01' }, asA);
    await updateEvent(null, { id: EA, title: 'x' }, asA);
    await deleteEvent(null, { id: EA }, asA);

    // events, insert, lookup + update, lookup + delete
    assert.equal(hasura.headers.length, 6);
    for (const headers of hasura.headers) {
      assert.equal(headers.authorization, `Bearer ${tokenOf(A)}`);
      assert.equal(headers['x-hasura-admin-secret'], undefined);
    }
  });
});
