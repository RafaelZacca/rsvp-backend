import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rsvpResolvers } from './rsvp.resolvers';
import { HasuraRequest, HasuraStub, startHasuraStub } from '../../test/hasuraStub';
import { A, B, UNKNOWN, asA, asB, withCode } from '../../test/contexts';

const EA = 'eeeeeeee-0000-4000-8000-00000000000a';
const RB = 'cccccccc-0000-4000-8000-0000000000b0';
const row = { id: RB, user_id: B, event_id: EA, status: 'going' };

const { createRsvp, updateRsvp, deleteRsvp } = rsvpResolvers.Mutation;

describe('RSVP mutations enforce ownership', () => {
  let hasura: HasuraStub;
  let eventExists: boolean;
  // Attendee of RB; null means RB does not exist.
  let attendee: string | null;
  let mutationResult: object | null;

  const mutations = () =>
    hasura.requests.filter((r) => /(insert|update|delete)_rsvps/.test(r.query));

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
    hasura.respond((body: HasuraRequest) => {
      if (body.query.includes('insert_rsvps_one'))
        return { data: { insert_rsvps_one: { id: RB, ...body.variables } } };
      if (body.query.includes('update_rsvps_by_pk'))
        return { data: { update_rsvps_by_pk: mutationResult } };
      if (body.query.includes('delete_rsvps_by_pk'))
        return { data: { delete_rsvps_by_pk: mutationResult } };
      if (body.query.includes('rsvps_by_pk'))
        return { data: { rsvps_by_pk: attendee ? { user_id: attendee } : null } };
      if (body.query.includes('events_by_pk'))
        return { data: { events_by_pk: eventExists ? { id: EA } : null } };
      return { errors: [{ message: 'unexpected query' }] };
    });
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    eventExists = true;
    attendee = B;
    mutationResult = row;
  });

  after(async () => {
    await hasura.close();
  });

  test('createRsvp is always for the caller (AC3)', async () => {
    const created = await createRsvp(null, { event_id: EA, status: 'going' }, asB);

    assert.deepEqual(created, { id: RB, user_id: B, event_id: EA, status: 'going' });
    assert.deepEqual(mutations()[0].variables, { user_id: B, event_id: EA, status: 'going' });
  });

  test('createRsvp ignores a user_id that reaches the resolver (AC3)', async () => {
    // A variable, not an object literal, so the stray user_id compiles; GraphQL validation
    // rejects it before a resolver ever sees it.
    const args = { user_id: A, event_id: EA, status: 'going' };
    await createRsvp(null, args, asB);

    assert.equal(mutations()[0].variables!.user_id, B);
  });

  test('the attendee can update and delete their RSVP (AC5)', async () => {
    assert.deepEqual(await updateRsvp(null, { id: RB, status: 'maybe' }, asB), row);
    assert.deepEqual(mutations()[0].variables, { id: RB, status: 'maybe' });
    assert.deepEqual(await deleteRsvp(null, { id: RB }, asB), row);
    assert.equal(mutations().length, 2);
  });

  test("the event creator gets FORBIDDEN on someone else's RSVP (AC6)", async () => {
    await assert.rejects(updateRsvp(null, { id: RB, status: 'maybe' }, asA), withCode('FORBIDDEN'));
    await assert.rejects(deleteRsvp(null, { id: RB }, asA), withCode('FORBIDDEN'));
    assert.equal(mutations().length, 0);
  });

  test('unknown ids give NOT_FOUND and nothing is written (AC11)', async () => {
    eventExists = false;
    attendee = null;
    await assert.rejects(
      createRsvp(null, { event_id: UNKNOWN, status: 'going' }, asA),
      withCode('NOT_FOUND', /Event not found/)
    );
    await assert.rejects(
      updateRsvp(null, { id: UNKNOWN, status: 'maybe' }, asA),
      withCode('NOT_FOUND', /RSVP not found/)
    );
    await assert.rejects(deleteRsvp(null, { id: UNKNOWN }, asA), withCode('NOT_FOUND'));
    assert.equal(mutations().length, 0);
  });

  test('a row deleted between lookup and mutation gives NOT_FOUND (AC11)', async () => {
    mutationResult = null;
    await assert.rejects(updateRsvp(null, { id: RB, status: 'maybe' }, asB), withCode('NOT_FOUND'));
    await assert.rejects(deleteRsvp(null, { id: RB }, asB), withCode('NOT_FOUND'));
  });

  test('malformed ids give BAD_USER_INPUT without calling Hasura (AC11)', async () => {
    await assert.rejects(
      createRsvp(null, { event_id: 'abc', status: 'going' }, asA),
      withCode('BAD_USER_INPUT', /event_id/)
    );
    await assert.rejects(
      updateRsvp(null, { id: 'abc', status: 'maybe' }, asA),
      withCode('BAD_USER_INPUT')
    );
    await assert.rejects(deleteRsvp(null, { id: 'abc' }, asA), withCode('BAD_USER_INPUT'));
    assert.equal(hasura.requests.length, 0);
  });

  test('no or invalid token gives UNAUTHENTICATED without calling Hasura (AC13)', async () => {
    for (const context of [{}, { user: { sub: 'qa' } }]) {
      await assert.rejects(
        createRsvp(null, { event_id: EA, status: 'going' }, context),
        withCode('UNAUTHENTICATED')
      );
      await assert.rejects(
        updateRsvp(null, { id: RB, status: 'x' }, context),
        withCode('UNAUTHENTICATED')
      );
      await assert.rejects(deleteRsvp(null, { id: RB }, context), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });
});
