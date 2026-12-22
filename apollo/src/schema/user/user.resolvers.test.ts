import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createUser, userResolvers } from './user.resolvers';
import { HasuraStub, hasuraError, startHasuraStub } from '../../test/hasuraStub';

const signedIn = { user: { sub: 'test-user' } };

describe('user resolvers never read or write password', () => {
  let hasura: HasuraStub;

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
  });

  beforeEach(() => {
    hasura.requests.length = 0;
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

  test('createUser does not send or select password (AC5, AC7)', async () => {
    const row = { id: 'u2', username: 'bob', email: 'b@example.com', external_id: 'ms-2' };
    hasura.respond(() => ({ data: { insert_users_one: row } }));

    const result = await createUser(null, {
      username: 'bob',
      email: 'b@example.com',
      external_id: 'ms-2',
    });

    assert.deepEqual(result, row);
    const [request] = hasura.requests;
    assert.doesNotMatch(request.query, /password/);
    assert.ok(!('password' in request.variables!));
  });

  test('createUser turns a Hasura error into a handled error, not a TypeError', async () => {
    hasura.respond(() => hasuraError('constraint-violation', 'Uniqueness violation.'));

    await assert.rejects(
      createUser(null, { username: 'dup', external_id: 'ms-dup' }),
      (err: any) => {
        assert.ok(!(err instanceof TypeError));
        assert.equal(err.extensions.code, 'CONFLICT');
        return true;
      }
    );
  });

  // Regression check for AC7: _set carries exactly the fields that were passed. AC6 (password
  // rejected) is guarded by the schema, see 'passing password to updateUser fails validation (AC6)'
  // in user.typeDefs.test.ts. The resolver forwards whatever arguments reach it, so this test cannot
  // tell the fixed code from the unfixed code on its own.
  test('updateUser sends only the given fields in _set (AC7 regression)', async () => {
    const row = { id: 'u3', username: 'carol', email: null, external_id: null };
    hasura.respond(() => ({ data: { update_users_by_pk: row } }));

    const result = await userResolvers.Mutation.updateUser(
      null,
      { id: 'u3', username: 'carol' },
      signedIn
    );

    assert.deepEqual(result, row);
    const [request] = hasura.requests;
    assert.doesNotMatch(request.query, /password/);
    assert.deepEqual(request.variables, { id: 'u3', _set: { username: 'carol' } });
  });

  test('users and updateUser still require authentication', async () => {
    await assert.rejects(userResolvers.Query.users(null, {}, {}), /Not authenticated/);
    await assert.rejects(
      userResolvers.Mutation.updateUser(null, { id: 'u3', username: 'x' }, {}),
      /Not authenticated/
    );
    assert.equal(hasura.requests.length, 0);
  });
});
