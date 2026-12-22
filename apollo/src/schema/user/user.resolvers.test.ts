import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { ApolloError } from 'apollo-server';
import { userResolvers } from './user.resolvers';
import { HasuraRequest, HasuraStub, hasuraError, startHasuraStub } from '../../test/hasuraStub';
import { A, B, UNKNOWN, asA, tokenOf, withCode } from '../../test/contexts';

const signedIn = asA;

describe('user resolvers never read or write password', () => {
  let hasura: HasuraStub;

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    hasura.headers.length = 0;
  });

  after(async () => {
    await hasura.close();
  });

  test('users does not select password and returns the rows from Hasura (AC4)', async () => {
    const rows = [{ id: 'u1', username: 'alice', email: 'a@example.com', external_id: 'ms-1' }];
    hasura.respond(() => ({ data: { users: rows } }));

    const result = await userResolvers.Query.users(null, {}, signedIn);

    assert.deepEqual(result, rows);
    assert.equal(hasura.requests.length, 1);
    assert.doesNotMatch(hasura.requests[0].query, /password/);
  });

  // Regression check for AC7: _set carries exactly the fields that were passed. AC6 (password
  // rejected) is guarded by the schema, see 'passing password to updateUser fails validation (AC6)'
  // in user.typeDefs.test.ts. The resolver forwards whatever arguments reach it, so this test cannot
  // tell the fixed code from the unfixed code on its own.
  test('updateUser sends only the given fields in _set (AC7 regression)', async () => {
    const row = { id: A, username: 'carol', email: null, external_id: null };
    hasura.respond((body) =>
      body.query.includes('update_users_by_pk')
        ? { data: { update_users_by_pk: row } }
        : { data: { users_by_pk: { id: A } } }
    );

    const result = await userResolvers.Mutation.updateUser(
      null,
      { id: A, username: 'carol' },
      signedIn
    );

    assert.deepEqual(result, row);
    const request = hasura.requests.find((r) => r.query.includes('update_users_by_pk'))!;
    assert.doesNotMatch(request.query, /password/);
    assert.deepEqual(request.variables, { id: A, _set: { username: 'carol' } });
  });

  test('users and updateUser still require authentication', async () => {
    await assert.rejects(userResolvers.Query.users(null, {}, {}), /Not authenticated/);
    await assert.rejects(
      userResolvers.Mutation.updateUser(null, { id: A, username: 'x' }, {}),
      /Not authenticated/
    );
    assert.equal(hasura.requests.length, 0);
  });

  test('users with a token but no user id claim gives UNAUTHENTICATED without calling Hasura', async () => {
    await assert.rejects(
      userResolvers.Query.users(null, {}, { user: { sub: 'qa' }, token: 'token-qa' }),
      withCode('UNAUTHENTICATED')
    );
    assert.equal(hasura.requests.length, 0);
  });

  test("users forwards the caller's JWT, so Hasura returns only their own account", async () => {
    hasura.respond(() => ({ data: { users: [] } }));

    await userResolvers.Query.users(null, {}, signedIn);

    assert.equal(hasura.headers.length, 1);
    assert.equal(hasura.headers[0].authorization, `Bearer ${tokenOf(A)}`);
    assert.equal(hasura.headers[0]['x-hasura-admin-secret'], undefined);
  });

  test('a Hasura error on users goes through the shared error mapping', async () => {
    hasura.respond(() => hasuraError('invalid-jwt', 'Could not verify JWT: JWTExpired'));
    const logged = mock.method(console, 'error', () => {});
    try {
      await assert.rejects(
        userResolvers.Query.users(null, {}, signedIn),
        withCode('UNAUTHENTICATED')
      );
    } finally {
      logged.mock.restore();
    }
  });
});

describe('user mutations enforce ownership', () => {
  let hasura: HasuraStub;
  // Lookup result; null means the user does not exist.
  let existing: string | null;
  let events: number;
  let rsvps: number;
  let mutationResult: object | null;

  const { updateUser, deleteUser } = userResolvers.Mutation;
  const mutations = () => hasura.requests.filter((r) => /(update|delete)_users/.test(r.query));

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    hasura.respond((body: HasuraRequest) => {
      if (body.query.includes('update_users_by_pk'))
        return { data: { update_users_by_pk: mutationResult } };
      if (body.query.includes('delete_users_by_pk'))
        return { data: { delete_users_by_pk: mutationResult } };
      if (body.query.includes('users_by_pk')) {
        const data: Record<string, unknown> = { users_by_pk: existing ? { id: existing } : null };
        if (body.query.includes('events_aggregate')) {
          data.events_aggregate = { aggregate: { count: events } };
          data.rsvps_aggregate = { aggregate: { count: rsvps } };
        }
        return { data };
      }
      return { errors: [{ message: 'unexpected query' }] };
    });
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    hasura.headers.length = 0;
    existing = A;
    events = 0;
    rsvps = 0;
    mutationResult = { id: A, username: 'qa-a', email: 'a@example.com', external_id: 'ms-a' };
  });

  after(async () => {
    await hasura.close();
  });

  test('createUser is not a public mutation (AC7)', () => {
    assert.ok(!('createUser' in userResolvers.Mutation));
  });

  test('a user can update their own account (AC8)', async () => {
    const result = await updateUser(null, { id: A, username: 'new' }, asA);

    assert.deepEqual(result, mutationResult);
    assert.deepEqual(mutations()[0].variables, { id: A, _set: { username: 'new' } });
  });

  test("another user's account gives NOT_FOUND and no mutation is sent", async () => {
    // Hasura only returns the caller's own row, so B's account is not found for A.
    existing = null;
    await assert.rejects(
      updateUser(null, { id: B, username: 'x' }, asA),
      withCode('NOT_FOUND', /^User not found$/)
    );
    await assert.rejects(deleteUser(null, { id: B }, asA), withCode('NOT_FOUND'));
    assert.equal(mutations().length, 0);
  });

  test("if the lookup returned another user's row, the owner check still gives FORBIDDEN", async () => {
    existing = B;
    await assert.rejects(updateUser(null, { id: B, username: 'x' }, asA), withCode('FORBIDDEN'));
    await assert.rejects(deleteUser(null, { id: B }, asA), withCode('FORBIDDEN'));
    assert.equal(mutations().length, 0);
  });

  test('deleteUser selects and returns external_id (AC10)', async () => {
    const result = await deleteUser(null, { id: A }, asA);

    assert.deepEqual(result, mutationResult);
    const [request] = mutations();
    assert.match(request.query, /delete_users_by_pk[\s\S]*external_id/);
    assert.match(hasura.requests[0].query, /events_aggregate[\s\S]*rsvps_aggregate/);
  });

  test('deleteUser with events or RSVPs gives CONFLICT and sends no delete (AC12)', async () => {
    events = 1;
    rsvps = 2;
    await assert.rejects(
      deleteUser(null, { id: A }, asA),
      withCode('CONFLICT', /User still has 1 event and 2 RSVPs/)
    );
    events = 0;
    rsvps = 1;
    await assert.rejects(deleteUser(null, { id: A }, asA), (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'CONFLICT');
      assert.equal(err.message, 'User still has 1 RSVP; delete it first');
      return true;
    });
    assert.equal(mutations().length, 0);
  });

  test('an explicit null username gives BAD_USER_INPUT without calling Hasura', async () => {
    await assert.rejects(
      updateUser(null, { id: A, username: null }, asA),
      withCode('BAD_USER_INPUT', /^username cannot be null$/)
    );
    assert.equal(hasura.requests.length, 0);

    await updateUser(null, { id: A, email: null }, asA);
    assert.deepEqual(mutations()[0].variables, { id: A, _set: { email: null } });
  });

  test('an unknown id gives NOT_FOUND (AC11)', async () => {
    existing = null;
    await assert.rejects(
      updateUser(null, { id: UNKNOWN, username: 'x' }, asA),
      withCode('NOT_FOUND')
    );
    await assert.rejects(deleteUser(null, { id: UNKNOWN }, asA), withCode('NOT_FOUND'));
    assert.equal(mutations().length, 0);
  });

  test('a row deleted between lookup and mutation gives NOT_FOUND (AC11)', async () => {
    mutationResult = null;
    await assert.rejects(updateUser(null, { id: A, username: 'x' }, asA), withCode('NOT_FOUND'));
    await assert.rejects(deleteUser(null, { id: A }, asA), withCode('NOT_FOUND'));
  });

  test('a malformed id gives BAD_USER_INPUT without calling Hasura (AC11)', async () => {
    await assert.rejects(
      updateUser(null, { id: 'abc', username: 'x' }, asA),
      withCode('BAD_USER_INPUT')
    );
    await assert.rejects(deleteUser(null, { id: 'abc' }, asA), withCode('BAD_USER_INPUT'));
    assert.equal(hasura.requests.length, 0);
  });

  test('no or invalid token gives UNAUTHENTICATED without calling Hasura (AC13)', async () => {
    for (const context of [{}, { user: { sub: 'qa' } }]) {
      await assert.rejects(
        updateUser(null, { id: A, username: 'x' }, context),
        withCode('UNAUTHENTICATED')
      );
      await assert.rejects(deleteUser(null, { id: A }, context), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });

  test("updateUser and deleteUser forward the caller's JWT and no admin secret", async () => {
    await updateUser(null, { id: A, username: 'new' }, asA);
    await deleteUser(null, { id: A }, asA);

    // lookup + update, lookup + delete
    assert.equal(hasura.headers.length, 4);
    for (const headers of hasura.headers) {
      assert.equal(headers.authorization, `Bearer ${tokenOf(A)}`);
      assert.equal(headers['x-hasura-admin-secret'], undefined);
    }
  });
});
