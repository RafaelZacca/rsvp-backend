import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import util from 'util';
import express from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import authRouter from './auth';
import { HasuraStub, hasuraError, startHasuraStub } from './test/hasuraStub';

describe('Microsoft OAuth routes (AC8)', { timeout: 5000 }, () => {
  let hasura: HasuraStub;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.MICROSOFT_CLIENT_ID = 'test-client-id';
    process.env.MICROSOFT_REDIRECT_URI = 'http://localhost:4000/auth/microsoft/callback';
    process.env.MICROSOFT_CLIENT_SECRET = 'test-client-secret';

    const app = express();
    app.use(authRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    hasura.requests.length = 0;
    hasura.headers.length = 0;
  });

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    // A request left hanging by an unanswered callback must not keep the file running.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hasura.close();
  });

  test('/auth/microsoft redirects to the Microsoft login page', async () => {
    const res = await fetch(`${baseUrl}/auth/microsoft`, { redirect: 'manual' });

    assert.equal(res.status, 302);
    assert.match(res.headers.get('location')!, /^https:\/\/login\.microsoftonline\.com\//);
  });

  test('callback signs up a new user without sending or selecting password', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'ms-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { id: 'ms-new', displayName: 'New User', mail: 'new@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? {
            data: {
              insert_users_one: {
                id: 'u-new',
                username: 'New User',
                email: 'new@example.com',
                external_id: 'ms-new',
              },
            },
          }
        : { data: { users: [] } }
    );

    const res = await fetch(`${baseUrl}/auth/microsoft/callback?code=x`);

    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    assert.ok(token);
    assert.equal((jwt.decode(token) as { email?: string }).email, 'new@example.com');

    const insert = hasura.requests.find((r) => r.query.includes('insert_users_one'));
    assert.ok(insert, 'expected a CreateUser request to Hasura');
    assert.doesNotMatch(insert.query, /password/);
    assert.deepEqual(insert.variables, {
      username: 'New User',
      email: 'new@example.com',
      external_id: 'ms-new',
    });
  });

  // Signs in as a Microsoft user who already has the account `stored`, and returns the decoded JWT.
  const signInExisting = async (stored: { id: string; email: string | null; username: string }) => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'ms-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { id: 'ms-returning', displayName: 'Changed Name', mail: 'changed@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? hasuraError('validation-failed', 'a returning user must not be inserted again')
        : // Like Hasura, answer only the fields the lookup selects.
          { data: { users: [body.query.includes('email') ? stored : { id: stored.id }] } }
    );

    const res = await fetch(`${baseUrl}/auth/microsoft/callback?code=x`);
    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    return jwt.verify(token, 'test-jwt-secret') as {
      sub: string;
      email?: string;
      'https://hasura.io/jwt/claims': Record<string, unknown>;
    };
  };

  test('the sign-in lookup selects the stored email and username', async () => {
    await signInExisting({ id: 'u-1', email: 'r@example.com', username: 'Returning' });

    assert.equal(hasura.requests.length, 1);
    assert.match(hasura.requests[0].query, /users\(where[\s\S]*\bid\s+email\s+username\s*\}/);
    assert.doesNotMatch(hasura.requests[0].query, /password/);
  });

  test("a returning user's token carries their stored email", async () => {
    const claims = await signInExisting({
      id: 'u-1',
      email: 'r@example.com',
      username: 'Returning',
    });

    assert.equal(claims.sub, 'u-1');
    assert.equal(claims.email, 'r@example.com');
    assert.equal(claims['https://hasura.io/jwt/claims']['x-hasura-user-id'], 'u-1');
  });

  test('a returning user without an email gets their username as the email claim', async () => {
    const claims = await signInExisting({ id: 'u-2', email: null, username: 'No Mail' });

    assert.equal(claims.email, 'No Mail');
  });

  test('sign-in reaches Hasura with the admin secret, not a user token', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'ms-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { id: 'ms-new', displayName: 'New User', mail: 'new@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? { data: { insert_users_one: { id: 'u-new', username: 'New User', email: null } } }
        : { data: { users: [] } }
    );

    const res = await fetch(`${baseUrl}/auth/microsoft/callback?code=x`);

    assert.equal(res.status, 200);
    // The lookup and the sign-up insert.
    assert.equal(hasura.headers.length, 2);
    for (const headers of hasura.headers) {
      assert.equal(headers['x-hasura-admin-secret'], 'test-secret');
      assert.equal(headers.authorization, undefined);
    }
  });

  // Signs in as a Microsoft user who has no account yet; `insert` is Hasura's answer to the
  // sign-up insert.
  const newMicrosoftUser = (insert: object) => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'ms-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { id: 'ms-dup', displayName: 'Dup User', mail: 'dup@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one') ? insert : { data: { users: [] } }
    );
  };

  // Calls the callback with console.error silenced and returns the status, body and log lines.
  // Each line is formatted the way console.error prints it, so a logged error object shows its
  // request config (and any secret in it).
  const callback = async (query: string) => {
    const logged = mock.method(console, 'error', () => {});
    try {
      const res = await fetch(`${baseUrl}/auth/microsoft/callback${query}`);
      const text = await res.text();
      return {
        status: res.status,
        type: res.headers.get('content-type') ?? '',
        text,
        logs: logged.mock.calls.map((call) => util.format(...call.arguments)),
      };
    } finally {
      logged.mock.restore();
    }
  };

  test('callback fails cleanly when Hasura rejects the sign-up', async () => {
    newMicrosoftUser(
      hasuraError('constraint-violation', 'Uniqueness violation. duplicate key value')
    );

    const res = await callback('?code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not create the user account' });
    assert.ok(res.logs.some((line) => line.includes('Could not create the user account')));
  });

  // Stand-in for Microsoft's token endpoint answering `status` and `body`. The real axios.post is
  // sent to it instead of Microsoft, so Microsoft is never called. `run` gets the URLs that
  // axios.post was given.
  const withTokenEndpoint = async (
    status: number,
    body: object,
    run: (tokenRequests: string[]) => Promise<void>
  ) => {
    const tokenRequests: string[] = [];
    const tokenStub = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => tokenStub.listen(0, '127.0.0.1', resolve));
    const tokenUrl = `http://127.0.0.1:${(tokenStub.address() as AddressInfo).port}/token`;

    const post = axios.post.bind(axios);
    mock.method(axios, 'post', (...[url, data, config]: Parameters<typeof post>) => {
      tokenRequests.push(url);
      return post(tokenUrl, data, config);
    });

    try {
      await run(tokenRequests);
    } finally {
      await new Promise<void>((resolve) => tokenStub.close(() => resolve()));
    }
  };

  test('a bogus code gives 400 and the API keeps serving', async () => {
    const graph = mock.method(axios, 'get', async () => {
      throw new Error('the profile must not be requested');
    });

    // Microsoft's answer to an unknown, expired or reused code.
    await withTokenEndpoint(
      400,
      {
        error: 'invalid_grant',
        error_description: "AADSTS70000: The provided value for the 'code' parameter is not valid.",
      },
      async (tokenRequests) => {
        const res = await callback('?code=bogus');

        assert.equal(res.status, 400);
        assert.match(res.type, /application\/json/);
        assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or expired authorization code' });
        assert.doesNotMatch(res.text, /AADSTS|invalid_grant|127\.0\.0\.1/);
        assert.deepEqual(tokenRequests, [
          'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        ]);
        assert.equal(graph.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes('status code 400')));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      }
    );

    const next = await fetch(`${baseUrl}/auth/microsoft`, { redirect: 'manual' });
    assert.equal(next.status, 302);
  });

  // Either signal on its own (status 400, or an invalid_grant error) means a bad code.
  const badCodeAnswers: [string, number, object][] = [
    [
      'a 400 with another error (invalid_request)',
      400,
      {
        error: 'invalid_request',
        error_description: "AADSTS900144: The request body must contain the 'code' parameter.",
      },
    ],
    [
      'invalid_grant with a non-400 status (401)',
      401,
      {
        error: 'invalid_grant',
        error_description: 'AADSTS54005: OAuth2 Authorization code was already redeemed.',
      },
    ],
  ];

  for (const [name, status, body] of badCodeAnswers) {
    test(`${name} gives 400`, async () => {
      const graph = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('?code=x');

        assert.equal(res.status, 400);
        assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or expired authorization code' });
        assert.doesNotMatch(res.text, /AADSTS|invalid_request|invalid_grant|127\.0\.0\.1/);
        assert.equal(tokenRequests.length, 1);
        assert.equal(graph.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes(`status code ${status}`)));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      });
    });
  }

  // Failures on the server's side or Microsoft's, not a bad code from the client.
  const upstreamFailures: [string, number, object][] = [
    [
      'a rejected client secret (401 invalid_client)',
      401,
      {
        error: 'invalid_client',
        error_description: 'AADSTS7000215: Invalid client secret provided.',
      },
    ],
    [
      'throttling (429)',
      429,
      { error: 'temporarily_unavailable', error_description: 'AADSTS50196: Too many requests.' },
    ],
    [
      'an unavailable token endpoint (503)',
      503,
      { error: 'temporarily_unavailable', error_description: 'AADSTS90033: Service unavailable.' },
    ],
  ];

  for (const [name, status, body] of upstreamFailures) {
    test(`${name} gives 502`, async () => {
      const graph = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('?code=x');

        assert.equal(res.status, 502);
        assert.deepEqual(JSON.parse(res.text), { error: 'Could not reach Microsoft sign-in' });
        assert.doesNotMatch(res.text, /AADSTS|invalid_client|127\.0\.0\.1/);
        assert.equal(tokenRequests.length, 1);
        assert.equal(graph.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes(`status code ${status}`)));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      });
    });
  }

  test('a missing code gives 400 without calling Microsoft', async () => {
    const post = mock.method(axios, 'post', async () => {
      throw new Error('the token endpoint must not be called');
    });

    for (const query of ['', '?error=access_denied', '?code=']) {
      const res = await callback(query);
      assert.equal(res.status, 400);
      assert.deepEqual(JSON.parse(res.text), { error: 'Missing authorization code' });
    }
    assert.equal(post.mock.callCount(), 0);
  });

  test('an unreachable token endpoint gives 502', async () => {
    mock.method(axios, 'post', async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'), {
        isAxiosError: true,
      });
    });

    const res = await callback('?code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not reach Microsoft sign-in' });
  });

  test('a failed profile request gives 502', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'ms-access-token' } }));
    mock.method(axios, 'get', async () => {
      throw new Error('Request failed with status code 401');
    });

    const res = await callback('?code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not read the Microsoft profile' });
    assert.ok(res.logs.some((line) => line.includes('status code 401')));
  });

  test('an unreachable Hasura gives 502 without naming its address', async () => {
    newMicrosoftUser({ data: {} });
    const endpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
    // Port 9 (discard) on loopback is closed, so the lookup is refused.
    process.env.HASURA_GRAPHQL_ENDPOINT = 'http://127.0.0.1:9/v1/graphql';

    try {
      const res = await callback('?code=x');

      assert.equal(res.status, 502);
      assert.deepEqual(JSON.parse(res.text), { error: 'Could not look up the user account' });
      assert.doesNotMatch(res.text, /127\.0\.0\.1|ECONNREFUSED/);
    } finally {
      process.env.HASURA_GRAPHQL_ENDPOINT = endpoint;
    }
  });
});
