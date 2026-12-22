import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { eventResolvers } from './event.resolvers';
import { HasuraRequest, HasuraStub, startHasuraStub } from '../../test/hasuraStub';
import { A, UNKNOWN, asA, asB, withCode } from '../../test/contexts';

const EA = 'eeeeeeee-0000-4000-8000-00000000000a';
const row = {
  id: EA,
  title: 'x',
  description: null,
  date: '2026-01-01T00:00:00+00:00',
  location: null,
};

const { createEvent, updateEvent, deleteEvent } = eventResolvers.Mutation;

describe('event mutations enforce ownership', () => {
  let hasura: HasuraStub;
  // Lookup result for EA; null means it does not exist.
  let owner: string | null;
  let rsvpCount: number;
  let mutationResult: object | null;

  const mutations = () =>
    hasura.requests.filter((r) => /(insert|update|delete)_events/.test(r.query));

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
    hasura.respond((body: HasuraRequest) => {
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
      return { errors: [{ message: 'unexpected query' }] };
    });
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    owner = A;
    rsvpCount = 0;
    mutationResult = row;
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

  test('createEvent records the caller from the token as creator (AC13)', async () => {
    const created = await createEvent(null, { title: 't', date: '2026-01-01' }, asA);

    assert.deepEqual(created, row);
    assert.equal(hasura.requests.length, 1);
    assert.deepEqual(hasura.requests[0].variables, {
      title: 't',
      date: '2026-01-01',
      creator_id: A,
    });
  });
});
