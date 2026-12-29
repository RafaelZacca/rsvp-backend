import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import util from 'util';
import express from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import authRouter from './auth';
import { createSignInState } from './signInState';
import { HasuraStub, hasuraError, startHasuraStub } from './test/hasuraStub';

const REDIRECT_URI = 'http://localhost:4000/auth/google/callback';

// Set before the tests are defined, because some of them sign states up front.
process.env.JWT_SECRET = 'test-jwt-secret';

describe('Google OAuth routes', { timeout: 5000 }, () => {
  let hasura: HasuraStub;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    hasura = await startHasuraStub();
    process.env.HASURA_GRAPHQL_ENDPOINT = hasura.url;
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = 'test-secret';
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_REDIRECT_URI = REDIRECT_URI;
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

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

  test('/auth/google redirects to Google and binds the state to the browser', async () => {
    const res = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });

    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location')!);
    assert.equal(
      location.origin + location.pathname,
      'https://accounts.google.com/o/oauth2/v2/auth'
    );
    const { state, ...params } = Object.fromEntries(location.searchParams);
    assert.deepEqual(params, {
      client_id: 'test-client-id',
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      scope: 'openid email profile',
    });
    const claims = jwt.verify(state, 'test-jwt-secret') as jwt.JwtPayload;
    assert.equal(claims.exp! - claims.iat!, 600);

    const [cookie, ...others] = res.headers.getSetCookie();
    assert.equal(others.length, 0);
    assert.match(cookie, /^rsvp_sign_in=[\w-]{43}; Max-Age=600; Path=\/auth\/google; /);
    assert.match(cookie, /; HttpOnly; SameSite=Lax$/);
    // The URL carries only a hash of the browser's key.
    const [, browserKey] = cookie.split(/[=;]/);
    assert.ok(!JSON.stringify(claims).includes(browserKey));
  });

  test('the sign-in cookie is Secure when the redirect URI is https', async () => {
    process.env.GOOGLE_REDIRECT_URI = 'https://rsvp.example.com/auth/google/callback';
    try {
      const res = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
      assert.match(res.headers.getSetCookie()[0], /; Secure/);
    } finally {
      process.env.GOOGLE_REDIRECT_URI = REDIRECT_URI;
    }
  });

  // Calls the callback the way a browser that started a sign-in does: with its state and cookie.
  const fetchCallback = (query: string, signIn = createSignInState()) =>
    fetch(`${baseUrl}/auth/google/callback?state=${signIn.state}${query}`, {
      headers: { Cookie: `theme=dark; rsvp_sign_in=${signIn.browserKey}` },
    });

  test('callback signs up a new user without sending or selecting password', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { sub: 'google-new', given_name: 'New', family_name: 'User', email: 'new@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? {
            data: {
              insert_users_one: {
                id: 'u-new',
                username: 'New User',
                email: 'new@example.com',
                external_id: 'google-new',
              },
            },
          }
        : { data: { users: [] } }
    );

    const res = await fetchCallback('&code=x');

    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    assert.ok(token);
    assert.match(
      res.headers.getSetCookie()[0],
      /^rsvp_sign_in=; Path=\/auth\/google; Expires=Thu, 01 Jan 1970/
    );
    assert.equal((jwt.decode(token) as { email?: string }).email, 'new@example.com');

    const insert = hasura.requests.find((r) => r.query.includes('insert_users_one'));
    assert.ok(insert, 'expected a CreateUser request to Hasura');
    assert.doesNotMatch(insert.query, /password/);
    assert.deepEqual(insert.variables, {
      username: 'New User',
      email: 'new@example.com',
      external_id: 'google-new',
    });
  });

  // Signs in as a Google user who already has the account `stored`, and returns the decoded JWT.
  const signInExisting = async (stored: { id: string; email: string | null; username: string }) => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: {
        sub: 'google-returning',
        given_name: 'Changed',
        family_name: 'Name',
        email: 'changed@example.com',
      },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? hasuraError('validation-failed', 'a returning user must not be inserted again')
        : // Like Hasura, answer only the fields the lookup selects.
          { data: { users: [body.query.includes('email') ? stored : { id: stored.id }] } }
    );

    const res = await fetchCallback('&code=x');
    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    return jwt.verify(token, 'test-jwt-secret') as {
      sub: string;
      email?: string;
      iat: number;
      exp: number;
      'https://hasura.io/jwt/claims': Record<string, unknown>;
    };
  };

  test('the sign-in lookup selects the stored email and username', async () => {
    await signInExisting({ id: 'u-1', email: 'r@example.com', username: 'Returning' });

    assert.equal(hasura.requests.length, 1);
    assert.match(hasura.requests[0].query, /users\(where[\s\S]*\bid\s+email\s+username\s*\}/);
    assert.doesNotMatch(hasura.requests[0].query, /password/);
  });

  test("a returning user's token lasts 1 hour and carries their stored email and role", async () => {
    const claims = await signInExisting({
      id: 'u-1',
      email: 'r@example.com',
      username: 'Returning',
    });

    assert.equal(claims.sub, 'u-1');
    assert.equal(claims.email, 'r@example.com');
    assert.equal(claims.exp - claims.iat, 3600);
    assert.deepEqual(claims['https://hasura.io/jwt/claims'], {
      'x-hasura-default-role': 'user',
      'x-hasura-allowed-roles': ['user'],
      'x-hasura-user-id': 'u-1',
    });
  });

  test('a returning user without an email gets their username as the email claim', async () => {
    const claims = await signInExisting({ id: 'u-2', email: null, username: 'No Mail' });

    assert.equal(claims.email, 'No Mail');
  });

  test('sign-in reaches Hasura with the admin secret, not a user token', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { sub: 'google-new', given_name: 'New', family_name: 'User', email: 'new@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one')
        ? { data: { insert_users_one: { id: 'u-new', username: 'New User', email: null } } }
        : { data: { users: [] } }
    );

    const res = await fetchCallback('&code=x');

    assert.equal(res.status, 200);
    // The lookup and the sign-up insert.
    assert.equal(hasura.headers.length, 2);
    for (const headers of hasura.headers) {
      assert.equal(headers['x-hasura-admin-secret'], 'test-secret');
      assert.equal(headers.authorization, undefined);
    }
  });

  test('both requests to Google time out after 10 seconds', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: { access_token: 'x' } }));
    const get = mock.method(axios, 'get', async () => ({ data: { sub: 'g', name: 'Ana' } }));
    hasura.respond(() => ({ data: { users: [{ id: 'u-1', username: 'Ana', email: null }] } }));

    const res = await fetchCallback('&code=x');

    assert.equal(res.status, 200);
    const timeouts = [...post.mock.calls, ...get.mock.calls].map(
      (call) => (call.arguments as unknown[]).at(-1) as { timeout?: number }
    );
    assert.deepEqual(
      timeouts.map(({ timeout }) => timeout),
      [10000, 10000]
    );
  });

  // Signs in as a Google user who has no account yet; `insert` is Hasura's answer to the
  // sign-up insert.
  const newGoogleUser = (insert: object) => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => ({
      data: { sub: 'google-dup', given_name: 'Dup', family_name: 'User', email: 'dup@example.com' },
    }));
    hasura.respond((body) =>
      body.query.includes('insert_users_one') ? insert : { data: { users: [] } }
    );
  };

  // Calls the callback with console.error silenced and returns the status, body, cookies and log
  // lines. Each line is formatted the way console.error prints it, so a logged error object shows
  // its request config (and any secret in it).
  const callback = async (query: string, send = () => fetchCallback(query)) => {
    const logged = mock.method(console, 'error', () => {});
    try {
      const res = await send();
      const text = await res.text();
      return {
        status: res.status,
        type: res.headers.get('content-type') ?? '',
        text,
        cookies: res.headers.getSetCookie(),
        logs: logged.mock.calls.map((call) => util.format(...call.arguments)),
      };
    } finally {
      logged.mock.restore();
    }
  };

  test('callback fails cleanly when Hasura rejects the sign-up', async () => {
    newGoogleUser(hasuraError('constraint-violation', 'Uniqueness violation. duplicate key value'));

    const res = await callback('&code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not create the user account' });
    assert.ok(res.logs.some((line) => line.includes('Could not create the user account')));
  });

  // Stand-in for Google's token endpoint answering `status` and `body`. The real axios.post is
  // sent to it instead of Google, so Google is never called. `run` gets the URLs that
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
    const profile = mock.method(axios, 'get', async () => {
      throw new Error('the profile must not be requested');
    });

    // Google's answer to an unknown, expired or reused code.
    await withTokenEndpoint(
      400,
      {
        error: 'invalid_grant',
        error_description: 'Malformed auth code.',
      },
      async (tokenRequests) => {
        const res = await callback('&code=bogus');

        assert.equal(res.status, 400);
        assert.match(res.type, /application\/json/);
        assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or expired authorization code' });
        assert.doesNotMatch(res.text, /auth code\.|invalid_grant|127\.0\.0\.1/);
        assert.deepEqual(tokenRequests, ['https://oauth2.googleapis.com/token']);
        assert.equal(profile.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes('status code 400')));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      }
    );

    const next = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
    assert.equal(next.status, 302);
  });

  // Either signal on its own (status 400, or an invalid_grant error) means a bad code.
  const badCodeAnswers: [string, number, object][] = [
    [
      'a 400 with another error (invalid_request)',
      400,
      {
        error: 'invalid_request',
        error_description: 'Missing required parameter: code',
      },
    ],
    [
      'invalid_grant with a non-400 status (401)',
      401,
      {
        error: 'invalid_grant',
        error_description: 'Bad Request',
      },
    ],
  ];

  for (const [name, status, body] of badCodeAnswers) {
    test(`${name} gives 400`, async () => {
      const profile = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('&code=x');

        assert.equal(res.status, 400);
        assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or expired authorization code' });
        assert.doesNotMatch(res.text, /invalid_request|invalid_grant|127\.0\.0\.1/);
        assert.equal(tokenRequests.length, 1);
        assert.equal(profile.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes(`status code ${status}`)));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      });
    });
  }

  // Failures on the server's side or Google's, not a bad code from the client.
  const upstreamFailures: [string, number, object][] = [
    [
      'a rejected client secret (401 invalid_client)',
      401,
      {
        error: 'invalid_client',
        error_description: 'Unauthorized',
      },
    ],
    [
      'throttling (429)',
      429,
      { error: 'temporarily_unavailable', error_description: 'Too many requests.' },
    ],
    [
      'an unavailable token endpoint (503)',
      503,
      { error: 'temporarily_unavailable', error_description: 'Service unavailable.' },
    ],
  ];

  for (const [name, status, body] of upstreamFailures) {
    test(`${name} gives 502`, async () => {
      const profile = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('&code=x');

        assert.equal(res.status, 502);
        assert.deepEqual(JSON.parse(res.text), { error: 'Could not reach Google sign-in' });
        assert.doesNotMatch(res.text, /invalid_client|127\.0\.0\.1/);
        assert.equal(tokenRequests.length, 1);
        assert.equal(profile.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes(`status code ${status}`)));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      });
    });
  }

  // Makes any call to Google fail the test, and checks that nothing was looked up or created.
  const withoutSideEffects = async (run: () => Promise<void>) => {
    const post = mock.method(axios, 'post', async () => {
      throw new Error('Google must not be called');
    });
    await run();
    assert.equal(post.mock.callCount(), 0);
    assert.equal(hasura.requests.length, 0);
  };

  const incomplete: [string, string, string][] = [
    ['a cancelled sign-in', '&error=access_denied', 'Sign-in was not completed'],
    ['an error sent with a code', '&error=server_error&code=x', 'Sign-in was not completed'],
    ['an empty error', '&error=', 'Sign-in was not completed'],
    ['no code', '', 'Missing authorization code'],
    ['an empty code', '&code=', 'Missing authorization code'],
    ['a repeated code', '&code=x&code=y', 'Missing authorization code'],
  ];

  for (const [name, query, error] of incomplete) {
    test(`${name} gives 400 without calling Google`, () =>
      withoutSideEffects(async () => {
        const res = await callback(query);

        assert.equal(res.status, 400);
        assert.deepEqual(JSON.parse(res.text), { error });
        // One attempt per cookie: it is cleared even though the sign-in failed.
        assert.match(res.cookies[0], /^rsvp_sign_in=; /);
        assert.ok(res.logs.every((line) => !/access_denied|server_error/.test(line)));
      }));
  }

  const { state, browserKey } = createSignInState();
  const other = createSignInState();
  const now = Math.floor(Date.now() / 1000);
  const claims = jwt.decode(state) as jwt.JwtPayload;
  const sign = (changes: object, key = 'test-jwt-secret') =>
    jwt.sign(JSON.parse(JSON.stringify({ ...claims, ...changes })), key);
  const accessToken = { aud: undefined, 'https://hasura.io/jwt/claims': {} };

  // Each is the query and the Cookie header of a callback that must be refused.
  const cookie = `rsvp_sign_in=${browserKey}`;
  const badStates: [string, string, string | undefined][] = [
    ['no state', '', cookie],
    ['an empty state', 'state=', cookie],
    ['a repeated state', `state=${state}&state=${state}`, cookie],
    ['an altered state', `state=${state.replace('.', '.A')}`, cookie],
    ['a state signed with another key', `state=${sign({}, 'another-key')}`, cookie],
    ['an expired state', `state=${sign({ iat: now - 660, exp: now - 60 })}`, cookie],
    ['a state older than its limit', `state=${sign({ iat: now - 660 })}`, cookie],
    ['a state without an expiry', `state=${sign({ exp: undefined })}`, cookie],
    ['a state without a browser', `state=${sign({ browser: undefined })}`, cookie],
    ['a state with a malformed browser', `state=${sign({ browser: 'x' })}`, cookie],
    ['an access token as the state', `state=${sign(accessToken)}`, cookie],
    ['no cookie', `state=${state}`, undefined],
    ['an empty cookie', `state=${state}`, 'rsvp_sign_in='],
    ["another sign-in's cookie", `state=${state}`, `rsvp_sign_in=${other.browserKey}`],
    ['two sign-in cookies', `state=${state}`, `${cookie}; rsvp_sign_in=${other.browserKey}`],
  ];

  for (const [name, query, header] of badStates) {
    test(`${name} gives 400 without calling Google`, () =>
      withoutSideEffects(async () => {
        const res = await callback('', () =>
          fetch(`${baseUrl}/auth/google/callback?${query}&code=x`, {
            headers: header === undefined ? {} : { Cookie: header },
          })
        );

        assert.equal(res.status, 400);
        assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or expired sign-in state' });
        // A forged callback must not break a sign-in in progress.
        assert.deepEqual(res.cookies, []);
      }));
  }

  test('an unreachable token endpoint gives 502', async () => {
    mock.method(axios, 'post', async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'), {
        isAxiosError: true,
      });
    });

    const res = await callback('&code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not reach Google sign-in' });
  });

  test('an empty answer from the token endpoint gives 502', async () => {
    mock.method(axios, 'post', async () => ({ data: null }));
    const profile = mock.method(axios, 'get', async () => {
      throw new Error('the profile must not be requested');
    });

    const res = await callback('&code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not read the Google profile' });
    assert.equal(profile.mock.callCount(), 0);
  });

  test('a failed profile request gives 502', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => {
      throw new Error('Request failed with status code 401');
    });

    const res = await callback('&code=x');

    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.text), { error: 'Could not read the Google profile' });
    assert.ok(res.logs.some((line) => line.includes('status code 401')));
  });

  const profiles: [string, object, object][] = [
    [
      'only a given name',
      { sub: 'g', given_name: ' Ana ', name: 'Display', email: 'a@example.com' },
      { username: 'Ana', email: 'a@example.com' },
    ],
    [
      'only a family name',
      { sub: 'g', given_name: ' ', family_name: 'Silva' },
      { username: 'Silva', email: null },
    ],
    ['only a display name', { sub: 'g', name: 'Display' }, { username: 'Display', email: null }],
    [
      'only an email',
      { sub: 'g', email: 'ana@example.com' },
      { username: 'ana', email: 'ana@example.com' },
    ],
    [
      'an email with nothing before @',
      { sub: 'g', email: '@example.com' },
      { username: '@example.com', email: '@example.com' },
    ],
  ];

  for (const [name, data, expected] of profiles) {
    test(`a new user with ${name} gets an account`, async () => {
      mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
      mock.method(axios, 'get', async () => ({ data }));
      hasura.respond((body) =>
        body.query.includes('insert_users_one')
          ? { data: { insert_users_one: { id: 'u-new', ...expected } } }
          : { data: { users: [] } }
      );

      const res = await callback('&code=x');

      assert.equal(res.status, 200);
      assert.deepEqual(hasura.requests[1].variables, { external_id: 'g', ...expected });
    });
  }

  const unusableProfiles: [string, unknown][] = [
    ['without a sub', { name: 'Ana', email: 'ana@example.com' }],
    ['with nothing to build a username from', { sub: 'g' }],
    ['that is not an object', null],
  ];

  for (const [name, data] of unusableProfiles) {
    test(`a profile ${name} gives 502 and no account`, async () => {
      mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
      mock.method(axios, 'get', async () => ({ data }));

      const res = await callback('&code=x');

      assert.equal(res.status, 502);
      assert.deepEqual(JSON.parse(res.text), { error: 'Could not read the Google profile' });
      assert.equal(hasura.requests.length, 0);
      assert.ok(res.logs.every((line) => !/Ana|example\.com|google-access-token/.test(line)));
    });
  }

  test('an unreachable Hasura gives 502 without naming its address', async () => {
    newGoogleUser({ data: {} });
    const endpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
    // Port 9 (discard) on loopback is closed, so the lookup is refused.
    process.env.HASURA_GRAPHQL_ENDPOINT = 'http://127.0.0.1:9/v1/graphql';

    try {
      const res = await callback('&code=x');

      assert.equal(res.status, 502);
      assert.deepEqual(JSON.parse(res.text), { error: 'Could not look up the user account' });
      assert.doesNotMatch(res.text, /127\.0\.0\.1|ECONNREFUSED/);
    } finally {
      process.env.HASURA_GRAPHQL_ENDPOINT = endpoint;
    }
  });
});
