import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { rsvpResolvers } from './rsvp.resolvers';
import { HasuraRequest, HasuraStub, hasuraError, startHasuraStub } from '../../test/hasuraStub';
import { A, B, UNKNOWN, asA, asB, tokenOf, withCode } from '../../test/contexts';

const EA = 'eeeeeeee-0000-4000-8000-00000000000a';
const RB = 'cccccccc-0000-4000-8000-0000000000b0';
const row = { id: RB, user_id: B, event_id: EA, status: 'accepted' };

const { rsvps } = rsvpResolvers.Query;
const { createRsvp, updateRsvp, deleteRsvp } = rsvpResolvers.Mutation;

describe('RSVP resolvers', () => {
  let hasura: HasuraStub;
  // Creator of EA; null means EA does not exist.
  let creator: string | null;
  // Attendee of RB; null means RB does not exist.
  let attendee: string | null;
  let mutationResult: object | null;
  // Returned for every request instead of the normal answer when set.
  let failure: object | null;
  // Returned for the insert only when set.
  let insertFailure: object | null;

  const mutations = () =>
    hasura.requests.filter((r) => /(insert|update|delete)_rsvps/.test(r.query));

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    hasura.respond((body: HasuraRequest) => {
      if (failure) return failure;
      if (insertFailure && body.query.includes('insert_rsvps_one')) return insertFailure;
      // Hasura presets user_id from the token; these tests sign in as B to create.
      if (body.query.includes('insert_rsvps_one'))
        return { data: { insert_rsvps_one: { id: RB, user_id: B, ...body.variables } } };
      if (body.query.includes('update_rsvps_by_pk'))
        return { data: { update_rsvps_by_pk: mutationResult } };
      if (body.query.includes('delete_rsvps_by_pk'))
        return { data: { delete_rsvps_by_pk: mutationResult } };
      if (body.query.includes('rsvps_by_pk'))
        return { data: { rsvps_by_pk: attendee ? { user_id: attendee } : null } };
      if (body.query.includes('events_by_pk'))
        return { data: { events_by_pk: creator ? { creator_id: creator } : null } };
      if (body.query.includes('rsvps {')) return { data: { rsvps: [row] } };
      return { errors: [{ message: 'unexpected query' }] };
    });
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    hasura.headers.length = 0;
    creator = A;
    attendee = B;
    mutationResult = row;
    failure = null;
    insertFailure = null;
  });

  after(async () => {
    await hasura.close();
  });

  test("createRsvp sends no user_id: Hasura presets it from the caller's token (AC3)", async () => {
    const created = await createRsvp(null, { event_id: EA, status: 'accepted' }, asB);

    assert.deepEqual(created, { id: RB, user_id: B, event_id: EA, status: 'accepted' });
    assert.doesNotMatch(mutations()[0].query, /user_id:/);
    assert.deepEqual(mutations()[0].variables, { event_id: EA, status: 'accepted' });
    assert.ok(hasura.headers.every((h) => h.authorization === `Bearer ${tokenOf(B)}`));
  });

  test('createRsvp ignores a user_id that reaches the resolver (AC3)', async () => {
    // A variable, not an object literal, so the stray user_id compiles; GraphQL validation
    // rejects it before a resolver ever sees it.
    const args = { user_id: A, event_id: EA, status: 'accepted' };
    await createRsvp(null, args, asB);

    assert.ok(!('user_id' in mutations()[0].variables!));
  });

  test('createRsvp and updateRsvp send each allowed answer to Hasura', async () => {
    for (const status of ['accepted', 'declined', 'maybe']) {
      hasura.requests.length = 0;
      await createRsvp(null, { event_id: EA, status }, asB);
      await updateRsvp(null, { id: RB, status }, asB);
      assert.deepEqual(
        mutations().map((r) => r.variables?.status),
        [status, status]
      );
    }
  });

  test('any other status gives BAD_USER_INPUT without calling Hasura', async () => {
    const message = /^status must be one of: accepted, declined, maybe$/;
    for (const status of ['pending', 'going', 'Accepted', ' accepted ', '']) {
      await assert.rejects(
        createRsvp(null, { event_id: EA, status }, asB),
        withCode('BAD_USER_INPUT', message)
      );
      await assert.rejects(
        updateRsvp(null, { id: RB, status }, asB),
        withCode('BAD_USER_INPUT', message)
      );
    }
    assert.equal(hasura.requests.length, 0);
  });

  test('the creator of an event cannot RSVP to it', async () => {
    creator = A.toUpperCase();
    await assert.rejects(
      createRsvp(null, { event_id: EA, status: 'accepted' }, asA),
      withCode('BAD_USER_INPUT', /host/)
    );
    assert.equal(mutations().length, 0);
  });

  test('a second RSVP to the same event gives CONFLICT', async () => {
    insertFailure = hasuraError(
      'constraint-violation',
      'Uniqueness violation. duplicate key value violates unique constraint "rsvps_event_id_user_id_key"'
    );
    await assert.rejects(
      createRsvp(null, { event_id: EA, status: 'maybe' }, asB),
      withCode('CONFLICT')
    );
  });

  test('the attendee can update and delete their RSVP (AC5)', async () => {
    assert.deepEqual(await updateRsvp(null, { id: RB, status: 'maybe' }, asB), row);
    assert.deepEqual(mutations()[0].variables, { id: RB, status: 'maybe' });
    assert.deepEqual(await deleteRsvp(null, { id: RB }, asB), row);
    assert.equal(mutations().length, 2);
  });

  // Hasura shows event creators the RSVPs on their events, so the lookup finds B's RSVP and the
  // attendee check answers.
  test("the event creator gets FORBIDDEN on someone else's RSVP (AC6)", async () => {
    await assert.rejects(updateRsvp(null, { id: RB, status: 'maybe' }, asA), withCode('FORBIDDEN'));
    await assert.rejects(deleteRsvp(null, { id: RB }, asA), withCode('FORBIDDEN'));
    assert.equal(mutations().length, 0);
  });

  test('unknown ids give NOT_FOUND and nothing is written (AC11)', async () => {
    creator = null;
    attendee = null;
    await assert.rejects(
      createRsvp(null, { event_id: UNKNOWN, status: 'accepted' }, asA),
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
      createRsvp(null, { event_id: 'abc', status: 'accepted' }, asA),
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
        createRsvp(null, { event_id: EA, status: 'accepted' }, context),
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

  test("an RSVP the caller can't see gives NOT_FOUND and nothing is written", async () => {
    // Hasura returns null for an RSVP on an event the caller neither attends nor created.
    attendee = null;
    await assert.rejects(
      updateRsvp(null, { id: RB, status: 'maybe' }, asA),
      withCode('NOT_FOUND', /^RSVP not found$/)
    );
    await assert.rejects(deleteRsvp(null, { id: RB }, asA), withCode('NOT_FOUND'));
    assert.equal(mutations().length, 0);
  });

  test('rsvps returns the rows Hasura returns for the caller', async () => {
    const result = await rsvps(null, {}, asA);

    assert.deepEqual(result, [row]);
    assert.equal(hasura.requests.length, 1);
    assert.match(hasura.requests[0].query, /rsvps \{\s+id\s+user_id\s+event_id\s+status\s+\}/);
  });

  test('rsvps without a token or user id claim gives UNAUTHENTICATED without calling Hasura', async () => {
    for (const context of [{}, { user: { sub: 'qa' }, token: 'token-qa' }]) {
      await assert.rejects(rsvps(null, {}, context), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });

  test('a Hasura error on rsvps goes through the shared error mapping', async () => {
    failure = hasuraError('invalid-jwt', 'Could not verify JWT: JWTExpired');
    const logged = mock.method(console, 'error', () => {});
    try {
      await assert.rejects(rsvps(null, {}, asA), withCode('UNAUTHENTICATED'));
    } finally {
      logged.mock.restore();
    }
  });

  test("every query and mutation forwards the caller's JWT and no admin secret", async () => {
    await rsvps(null, {}, asB);
    await createRsvp(null, { event_id: EA, status: 'accepted' }, asB);
    await updateRsvp(null, { id: RB, status: 'maybe' }, asB);
    await deleteRsvp(null, { id: RB }, asB);

    // rsvps, event lookup + insert, lookup + update, lookup + delete
    assert.equal(hasura.headers.length, 7);
    for (const headers of hasura.headers) {
      assert.equal(headers.authorization, `Bearer ${tokenOf(B)}`);
      assert.equal(headers['x-hasura-admin-secret'], undefined);
    }
  });
});
