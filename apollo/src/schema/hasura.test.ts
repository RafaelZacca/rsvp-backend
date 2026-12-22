import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import { ApolloError } from 'apollo-server';
import { callHasura, callHasuraAsAdmin } from './hasura';
import { HasuraStub, hasuraError, startHasuraStub } from '../test/hasuraStub';
import { A, asA, tokenOf, withCode } from '../test/contexts';

describe('callHasura', () => {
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

  test('sends the query and variables and returns data', async () => {
    hasura.respond(() => ({ data: { events: [{ id: 'e1' }] } }));

    const data = await callHasura<{ events: { id: string }[] }>(asA, 'query Q($id: uuid!) { x }', {
      id: 'e1',
    });

    assert.deepEqual(data, { events: [{ id: 'e1' }] });
    assert.deepEqual(hasura.requests, [
      { query: 'query Q($id: uuid!) { x }', variables: { id: 'e1' } },
    ]);
  });

  test("forwards the caller's JWT and never the admin secret", async () => {
    hasura.respond(() => ({ data: {} }));

    await callHasura(asA, 'query { x }');

    assert.equal(hasura.headers.length, 1);
    assert.equal(hasura.headers[0].authorization, `Bearer ${tokenOf(A)}`);
    assert.equal(hasura.headers[0]['x-hasura-admin-secret'], undefined);
    assert.equal(hasura.headers[0]['content-type'], 'application/json');
  });

  test('without a token it rejects UNAUTHENTICATED and sends nothing', async () => {
    for (const context of [{}, { user: asA.user }]) {
      await assert.rejects(callHasura(context, 'query { x }'), withCode('UNAUTHENTICATED'));
    }
    assert.equal(hasura.requests.length, 0);
  });

  // Codes and messages as Hasura v2.40 returns them for an expired token and for a token without
  // the claims namespace.
  for (const [code, message] of [
    ['invalid-jwt', 'Could not verify JWT: JWTExpired'],
    ['jwt-invalid-claims', "claims key: 'https://hasura.io/jwt/claims' not found"],
  ]) {
    test(`${code} becomes UNAUTHENTICATED and the cause is logged`, async () => {
      hasura.respond(() => hasuraError(code, message));
      const logged = mock.method(console, 'error', () => {});
      try {
        await assert.rejects(
          callHasura(asA, 'query { x }'),
          withCode('UNAUTHENTICATED', /^Not authenticated$/)
        );
      } finally {
        logged.mock.restore();
      }
      assert.ok(logged.mock.calls.some((call) => call.arguments.join(' ').includes(message)));
    });
  }

  test('data-exception becomes BAD_USER_INPUT with the Hasura message', async () => {
    const message = 'invalid input syntax for type uuid: "abc"';
    hasura.respond(() => hasuraError('data-exception', message));

    await assert.rejects(callHasura(asA, 'query { x }'), (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'BAD_USER_INPUT');
      assert.equal(err.message, message);
      return true;
    });
  });

  test('constraint-violation becomes CONFLICT', async () => {
    hasura.respond(() =>
      hasuraError('constraint-violation', 'Foreign key violation. update or delete on table ...')
    );

    await assert.rejects(callHasura(asA, 'mutation { x }'), (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'CONFLICT');
      assert.equal(err.message, 'Conflicts with existing data');
      return true;
    });
  });

  test('a Not-NULL constraint-violation becomes BAD_USER_INPUT naming the column', async () => {
    // Message as Hasura v2.40 reports an insert that leaves a NOT NULL column without a value.
    hasura.respond(() =>
      hasuraError(
        'constraint-violation',
        'Not-NULL violation. null value in column "username" of relation "users" violates not-null constraint'
      )
    );

    await assert.rejects(callHasura(asA, 'mutation { x }'), (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'BAD_USER_INPUT');
      assert.equal(err.message, 'username cannot be null');
      return true;
    });
  });

  for (const [label, body] of [
    ['an unknown error code', hasuraError('validation-failed', 'field "x" not found')],
    ['an empty body', {}],
    ['null data', { data: null }],
  ] as const) {
    test(`${label} gives a generic error, never a TypeError`, async () => {
      hasura.respond(() => body);

      await assert.rejects(callHasura(asA, 'query { x }'), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof TypeError));
        assert.equal(err.message, 'Hasura request failed');
        return true;
      });
    });
  }

  test('a body that is not JSON gives a generic error', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.end('<html>bad gateway</html>'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
    process.env.HASURA_GRAPHQL_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      await assert.rejects(callHasura(asA, 'query { x }'), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof TypeError));
        assert.equal(err.message, 'Hasura request failed');
        return true;
      });
    } finally {
      process.env.HASURA_GRAPHQL_ENDPOINT = endpoint;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('an unreachable Hasura gives a generic error and logs the cause', async () => {
    // Take a free port and close it again, so the request is refused.
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const endpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
    process.env.HASURA_GRAPHQL_ENDPOINT = `http://127.0.0.1:${port}/v1/graphql`;
    const logged = mock.method(console, 'error', () => {});
    try {
      await assert.rejects(callHasura(asA, 'query { x }'), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, 'Hasura request failed');
        assert.ok(!(err instanceof TypeError));
        return true;
      });
    } finally {
      logged.mock.restore();
      process.env.HASURA_GRAPHQL_ENDPOINT = endpoint;
    }

    assert.ok(logged.mock.calls.some((call) => /ECONNREFUSED/.test(call.arguments.join(' '))));
  });
});

describe('callHasuraAsAdmin', () => {
  let hasura: HasuraStub;

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    hasura.respond(() => ({ data: { users: [] } }));
  });

  beforeEach(() => {
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
    hasura.requests.length = 0;
    hasura.headers.length = 0;
  });

  after(async () => {
    await hasura.close();
  });

  test('sends the admin secret and no Authorization header', async () => {
    const data = await callHasuraAsAdmin<{ users: unknown[] }>('query { users { id } }');

    assert.deepEqual(data, { users: [] });
    assert.equal(hasura.headers.length, 1);
    assert.equal(hasura.headers[0]['x-hasura-admin-secret'], 'test-secret');
    assert.equal(hasura.headers[0].authorization, undefined);
  });

  test('without HASURA_GRAPHQL_ADMIN_SECRET it fails without calling Hasura', async () => {
    delete process.env.HASURA_GRAPHQL_ADMIN_SECRET;
    const logged = mock.method(console, 'error', () => {});
    try {
      await assert.rejects(callHasuraAsAdmin('query { users { id } }'), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, 'Hasura request failed');
        return true;
      });
    } finally {
      logged.mock.restore();
    }

    assert.equal(hasura.requests.length, 0);
    assert.ok(
      logged.mock.calls.some((call) => /ADMIN_SECRET is not set/.test(call.arguments.join(' ')))
    );
  });
});
