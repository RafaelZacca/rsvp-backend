import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import util from 'util';
import express from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import authRouter from './auth';
import { createSignInCode } from './signInCodes';
import { createSignInState } from './signInState';
import { HasuraStub, hasuraError, startHasuraStub } from './test/hasuraStub';

const REDIRECT_URI = 'http://localhost:4000/auth/google/callback';
const WEB_APP_URL = 'http://localhost:5173';

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const VERIFIER = 'the-verifier-of-the-tests.0123456789~ABCDEF_';
const CHALLENGE = challengeOf(VERIFIER);
const START = `/auth/google?code_challenge=${CHALLENGE}`;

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
    process.env.WEB_APP_URL = WEB_APP_URL;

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
    const res = await fetch(`${baseUrl}${START}`, { redirect: 'manual' });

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
      prompt: 'select_account',
    });
    const claims = jwt.verify(state, 'test-jwt-secret') as jwt.JwtPayload;
    assert.equal(claims.exp! - claims.iat!, 600);
    assert.equal(claims.code_challenge, CHALLENGE);

    const [cookie, ...others] = res.headers.getSetCookie();
    assert.equal(others.length, 0);
    assert.match(cookie, /^rsvp_sign_in=[\w-]{43}; Max-Age=600; Path=\/auth\/google; /);
    assert.match(cookie, /; HttpOnly; SameSite=Lax$/);
    // The URL carries only a hash of the browser's key.
    const [, browserKey] = cookie.split(/[=;]/);
    assert.ok(!JSON.stringify(claims).includes(browserKey));
  });

  for (const extra of [
    'prompt=none',
    'prompt=consent',
    'login_hint=x@example.com',
    'hd=example.com',
  ]) {
    test(`a start with ${extra} still asks Google only for the account chooser`, async () => {
      const res = await fetch(`${baseUrl}${START}&${extra}`, { redirect: 'manual' });

      assert.equal(res.status, 302);
      const { searchParams } = new URL(res.headers.get('location')!);
      // A list of pairs, so a repeated parameter shows up too.
      assert.deepEqual(
        [...searchParams].filter(([name]) => name !== 'state'),
        [
          ['client_id', 'test-client-id'],
          ['response_type', 'code'],
          ['redirect_uri', REDIRECT_URI],
          ['scope', 'openid email profile'],
          ['prompt', 'select_account'],
        ]
      );
    });
  }

  test('the sign-in cookie is Secure when the redirect URI is https', async () => {
    process.env.GOOGLE_REDIRECT_URI = 'https://rsvp.example.com/auth/google/callback';
    try {
      const res = await fetch(`${baseUrl}${START}`, { redirect: 'manual' });
      assert.match(res.headers.getSetCookie()[0], /; Secure/);
    } finally {
      process.env.GOOGLE_REDIRECT_URI = REDIRECT_URI;
    }
  });

  const badChallenges: [string, string][] = [
    ['no challenge', ''],
    ['an empty challenge', '?code_challenge='],
    ['a repeated challenge', `?code_challenge=${CHALLENGE}&code_challenge=${CHALLENGE}`],
    ['a short challenge', `?code_challenge=${CHALLENGE.slice(1)}`],
    ['a long challenge', `?code_challenge=${CHALLENGE}A`],
    ['a challenge that is not base64url', `?code_challenge=${CHALLENGE.slice(1)}%2B`],
  ];

  for (const [name, query] of badChallenges) {
    test(`a start with ${name} gives 400, without a cookie or a redirect`, async () => {
      const res = await silently(() =>
        fetch(`${baseUrl}/auth/google${query}`, { redirect: 'manual' })
      );

      assert.equal(res.status, 400);
      assert.deepEqual(JSON.parse(res.text), { error: 'Missing or invalid code_challenge' });
      assert.deepEqual(res.cookies, []);
      assert.equal(res.location, null);
    });
  }

  // Calls the callback the way a browser that started a sign-in does: with its state and cookie.
  const fetchCallback = (query: string, signIn = createSignInState(CHALLENGE)) =>
    fetch(`${baseUrl}/auth/google/callback?state=${signIn.state}${query}`, {
      headers: { Cookie: `theme=dark; rsvp_sign_in=${signIn.browserKey}` },
      redirect: 'manual',
    });

  // Sends a request with console.error silenced and returns the answer and the log lines. Each line
  // is formatted the way console.error prints it, so a logged error object shows its request config
  // (and any secret in it).
  const silently = async (send: () => Promise<Response>) => {
    const logged = mock.method(console, 'error', () => {});
    try {
      const res = await send();
      return {
        status: res.status,
        headers: res.headers,
        location: res.headers.get('location'),
        text: await res.text(),
        cookies: res.headers.getSetCookie(),
        logs: logged.mock.calls.map((call) => util.format(...call.arguments)),
      };
    } finally {
      logged.mock.restore();
    }
  };

  const callback = (query: string, send = () => fetchCallback(query)) => silently(send);

  type Answer = Awaited<ReturnType<typeof silently>>;

  // Checks that the browser went back to the web app with exactly `fragment`, and nothing else.
  const assertReturned = (res: Answer, fragment: string | RegExp, webApp = WEB_APP_URL) => {
    assert.equal(res.status, 302);
    const [url, hash, ...rest] = res.location!.split('#');
    assert.equal(url, `${webApp}/auth/callback`);
    if (typeof fragment === 'string') assert.equal(hash, fragment);
    else assert.match(hash, fragment);
    assert.equal(rest.length, 0);
    assert.equal(res.text, '');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  };

  const codeOf = (res: Answer) => {
    assertReturned(res, /^code=[\w-]{43}$/);
    return res.location!.split('#code=')[1];
  };

  const postToken = (body: string, headers: Record<string, string> = {}) =>
    silently(() =>
      fetch(`${baseUrl}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
      })
    );

  const exchange = (code: string, verifier = VERIFIER) =>
    postToken(JSON.stringify({ code, code_verifier: verifier }));

  const tokenOf = (res: Answer): string => {
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { token, ...rest } = JSON.parse(res.text);
    assert.deepEqual(rest, {});
    return token;
  };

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

    const res = await callback('&code=x');
    const token = tokenOf(await exchange(codeOf(res)));

    assert.match(res.cookies[0], /^rsvp_sign_in=; Path=\/auth\/google; Expires=Thu, 01 Jan 1970/);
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

    const token = tokenOf(await exchange(codeOf(await callback('&code=x'))));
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

    codeOf(await callback('&code=x'));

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

    codeOf(await callback('&code=x'));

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

  test('callback fails cleanly when Hasura rejects the sign-up', async () => {
    newGoogleUser(hasuraError('constraint-violation', 'Uniqueness violation. duplicate key value'));

    const res = await callback('&code=x');

    assertReturned(res, 'error=unavailable');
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

  test('a bogus code returns to the web app as expired and the API keeps serving', async () => {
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

        assertReturned(res, 'error=expired');
        assert.deepEqual(tokenRequests, ['https://oauth2.googleapis.com/token']);
        assert.equal(profile.mock.callCount(), 0);
        assert.ok(res.logs.some((line) => line.includes('status code 400')));
        assert.ok(res.logs.every((line) => !line.includes('test-client-secret')));
      }
    );

    const next = await fetch(`${baseUrl}${START}`, { redirect: 'manual' });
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
    test(`${name} returns to the web app as expired`, async () => {
      const profile = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('&code=x');

        assertReturned(res, 'error=expired');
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
    test(`${name} returns to the web app as unavailable`, async () => {
      const profile = mock.method(axios, 'get', async () => {
        throw new Error('the profile must not be requested');
      });

      await withTokenEndpoint(status, body, async (tokenRequests) => {
        const res = await callback('&code=x');

        assertReturned(res, 'error=unavailable');
        assert.ok(res.logs.some((line) => line.includes('Could not reach Google sign-in')));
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
    ['a cancelled sign-in', '&error=access_denied', 'cancelled'],
    ['a repeated error', '&error=access_denied&error=access_denied', 'failed'],
    ['an error sent with a code', '&error=server_error&code=x', 'failed'],
    ['an empty error sent with a code', '&error=&code=x', 'failed'],
    ['no code', '', 'failed'],
    ['an empty code', '&code=', 'failed'],
    ['a repeated code', '&code=x&code=y', 'failed'],
  ];

  for (const [name, query, reason] of incomplete) {
    test(`${name} returns to the web app as ${reason} without calling Google`, () =>
      withoutSideEffects(async () => {
        const res = await callback(query);

        assertReturned(res, `error=${reason}`);
        // One attempt per cookie: it is cleared even though the sign-in failed.
        assert.match(res.cookies[0], /^rsvp_sign_in=; /);
        assert.ok(res.logs.every((line) => !/access_denied|server_error/.test(line)));
      }));
  }

  const { state, browserKey } = createSignInState(CHALLENGE);
  const other = createSignInState(CHALLENGE);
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
    ['a state without a challenge', `state=${sign({ code_challenge: undefined })}`, cookie],
    ['a state with a malformed challenge', `state=${sign({ code_challenge: 'x' })}`, cookie],
    ['an access token as the state', `state=${sign(accessToken)}`, cookie],
    ['no cookie', `state=${state}`, undefined],
    ['an empty cookie', `state=${state}`, 'rsvp_sign_in='],
    ["another sign-in's cookie", `state=${state}`, `rsvp_sign_in=${other.browserKey}`],
    ['two sign-in cookies', `state=${state}`, `${cookie}; rsvp_sign_in=${other.browserKey}`],
  ];

  for (const [name, query, header] of badStates) {
    test(`${name} returns to the web app as expired without calling Google`, () =>
      withoutSideEffects(async () => {
        const res = await callback('', () =>
          fetch(`${baseUrl}/auth/google/callback?${query}&code=x`, {
            headers: header === undefined ? {} : { Cookie: header },
            redirect: 'manual',
          })
        );

        assertReturned(res, 'error=expired');
        // A forged callback must not break a sign-in in progress.
        assert.deepEqual(res.cookies, []);
      }));
  }

  test('an unreachable token endpoint returns as unavailable', async () => {
    mock.method(axios, 'post', async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'), {
        isAxiosError: true,
      });
    });

    const res = await callback('&code=x');

    assertReturned(res, 'error=unavailable');
    assert.ok(res.logs.some((line) => line.includes('Could not reach Google sign-in')));
  });

  test('an empty answer from the token endpoint returns as unavailable', async () => {
    mock.method(axios, 'post', async () => ({ data: null }));
    const profile = mock.method(axios, 'get', async () => {
      throw new Error('the profile must not be requested');
    });

    const res = await callback('&code=x');

    assertReturned(res, 'error=unavailable');
    assert.ok(res.logs.some((line) => line.includes('Could not read the Google profile')));
    assert.equal(profile.mock.callCount(), 0);
  });

  test('a failed profile request returns as unavailable', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
    mock.method(axios, 'get', async () => {
      throw new Error('Request failed with status code 401');
    });

    const res = await callback('&code=x');

    assertReturned(res, 'error=unavailable');
    assert.ok(res.logs.some((line) => line.includes('Could not read the Google profile')));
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

      codeOf(await callback('&code=x'));

      assert.deepEqual(hasura.requests[1].variables, { external_id: 'g', ...expected });
    });
  }

  const unusableProfiles: [string, unknown][] = [
    ['without a sub', { name: 'Ana', email: 'ana@example.com' }],
    ['with nothing to build a username from', { sub: 'g' }],
    ['that is not an object', null],
  ];

  for (const [name, data] of unusableProfiles) {
    test(`a profile ${name} returns as unavailable and creates no account`, async () => {
      mock.method(axios, 'post', async () => ({ data: { access_token: 'google-access-token' } }));
      mock.method(axios, 'get', async () => ({ data }));

      const res = await callback('&code=x');

      assertReturned(res, 'error=unavailable');
      assert.ok(res.logs.some((line) => line.includes('Could not read the Google profile')));
      assert.equal(hasura.requests.length, 0);
      assert.ok(res.logs.every((line) => !/Ana|example\.com|google-access-token/.test(line)));
    });
  }

  test('an unreachable Hasura returns as unavailable without naming its address', async () => {
    newGoogleUser({ data: {} });
    const endpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
    // Port 9 (discard) on loopback is closed, so the lookup is refused.
    process.env.HASURA_GRAPHQL_ENDPOINT = 'http://127.0.0.1:9/v1/graphql';

    try {
      const res = await callback('&code=x');

      assertReturned(res, 'error=unavailable');
      assert.ok(res.logs.some((line) => line.includes('Could not look up the user account')));
    } finally {
      process.env.HASURA_GRAPHQL_ENDPOINT = endpoint;
    }
  });

  test('an unexpected error returns to the web app as failed', async () => {
    newGoogleUser({ data: {} });
    // Not a list of users, so reading it throws.
    hasura.respond(() => ({ data: {} }));

    const res = await callback('&code=x');

    assertReturned(res, 'error=failed');
    assert.match(res.logs[0], /^GET \/auth\/google\/callback failed: Cannot read properties/);
  });

  test('only WEB_APP_URL decides where the browser returns to', async () => {
    process.env.WEB_APP_URL = 'https://rsvp.example.com/app/';
    try {
      const signIn = createSignInState(CHALLENGE);
      const res = await callback('', () =>
        fetch(
          `${baseUrl}/auth/google/callback?state=${signIn.state}&error=access_denied` +
            '&redirect_uri=https://evil.example&return_to=https://evil.example',
          {
            headers: {
              Cookie: `rsvp_sign_in=${signIn.browserKey}`,
              Origin: 'https://evil.example',
              Referer: 'https://evil.example/',
              'X-Forwarded-Host': 'evil.example',
            },
            redirect: 'manual',
          }
        )
      );

      assertReturned(res, 'error=cancelled', 'https://rsvp.example.com/app');
    } finally {
      process.env.WEB_APP_URL = WEB_APP_URL;
    }
  });

  const newCode = (user = 'u-1', challenge = CHALLENGE) =>
    createSignInCode({ user: { id: user, username: user, email: null }, codeChallenge: challenge });

  const assertRefused = (res: Answer, status: number, error: string) => {
    assert.equal(res.status, status);
    assert.deepEqual(JSON.parse(res.text), { error });
    assert.equal(res.headers.get('cache-control'), 'no-store');
  };
  const BAD_CODE = 'Invalid or expired sign-in code';
  const BAD_REQUEST = 'Invalid sign-in code request';

  test('a code works once', async () => {
    const code = newCode();

    tokenOf(await exchange(code));

    const again = await exchange(code);
    assertRefused(again, 400, BAD_CODE);
    assert.deepEqual(again.logs, [`POST /auth/token failed: ${BAD_CODE}`]);
  });

  test('of several simultaneous exchanges of a code, one succeeds', async () => {
    const code = newCode();
    const body = JSON.stringify({ code, code_verifier: VERIFIER });
    const send = () =>
      fetch(`${baseUrl}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).then((res) => res.status);

    mock.method(console, 'error', () => {});
    const statuses = await Promise.all(Array.from({ length: 20 }, send));

    assert.deepEqual(statuses.sort(), [200, ...Array(19).fill(400)]);
  });

  test('an unknown code gives 400', async () => {
    assertRefused(await exchange('never-issued'), 400, BAD_CODE);
  });

  for (const [name, verifier, error] of [
    ["another sign-in's verifier", 'x'.repeat(43), BAD_CODE],
    ['a malformed verifier', 'too-short', BAD_REQUEST],
  ]) {
    test(`${name} gives 400 and spends the code`, async () => {
      const code = newCode();

      assertRefused(await exchange(code, verifier), 400, error);
      assertRefused(await exchange(code), 400, BAD_CODE);
    });
  }

  for (const length of [43, 128]) {
    test(`a verifier of ${length} characters is accepted`, async () => {
      const verifier = '-._~aZ09'.repeat(16).slice(0, length);

      tokenOf(await exchange(newCode('u-1', challengeOf(verifier)), verifier));
    });
  }

  const json = 'application/json';
  const badBodies: [string, number, string, string][] = [
    ['text that is not JSON', 400, json, 'SECRET'],
    ['cut-off JSON', 400, json, '{"code":"SECRET'],
    ['a JSON string', 400, json, '"SECRET"'],
    ['null', 400, json, 'null'],
    ['a list', 400, json, '["SECRET"]'],
    ['an empty body', 400, json, ''],
    ['no code', 400, json, `{"code_verifier":"${VERIFIER}"}`],
    ['an empty code', 400, json, `{"code":"","code_verifier":"${VERIFIER}"}`],
    ['a code that is not a string', 400, json, `{"code":["SECRET"],"code_verifier":"${VERIFIER}"}`],
    ['no verifier', 400, json, '{"code":"SECRET"}'],
    ['a verifier that is not a string', 400, json, '{"code":"SECRET","code_verifier":{"a":1}}'],
    ['a verifier of 42', 400, json, `{"code":"SECRET","code_verifier":"${'v'.repeat(42)}"}`],
    ['a verifier of 129', 400, json, `{"code":"SECRET","code_verifier":"${'v'.repeat(129)}"}`],
    ['a verifier with a +', 400, json, `{"code":"SECRET","code_verifier":"+${'v'.repeat(43)}"}`],
    ['more than 1 kB', 413, json, `{"code":"${'SECRET'.repeat(200)}"}`],
    ['a form', 415, 'application/x-www-form-urlencoded', 'code=SECRET'],
    ['JSON sent as text', 415, 'text/plain', '{"code":"SECRET"}'],
    ['an unknown charset', 415, `${json}; charset=SECRET`, '{"code":"SECRET"}'],
  ];

  for (const [name, status, type, body] of badBodies) {
    test(`an exchange with ${name} gives ${status} without repeating the body`, async () => {
      const res = await postToken(body, { 'Content-Type': type });

      assertRefused(res, status, BAD_REQUEST);
      assert.equal(res.logs.length, 1);
      assert.doesNotMatch(res.logs[0], /SECRET|verifier|vvv/);
    });
  }

  const preflight = (origin: string) =>
    fetch(`${baseUrl}/auth/token`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });

  test("the web app's origin may exchange a code, without credentials", async () => {
    const allowed = await preflight(WEB_APP_URL);
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), WEB_APP_URL);
    assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST');
    assert.equal(allowed.headers.get('access-control-allow-headers'), 'Content-Type');
    assert.equal(allowed.headers.get('access-control-allow-credentials'), null);

    // Errors too, or the page couldn't tell a refused code from a network failure.
    for (const body of ['{}', 'not JSON']) {
      const res = await postToken(body, { Origin: WEB_APP_URL });
      assert.equal(res.headers.get('access-control-allow-origin'), WEB_APP_URL);
      assert.equal(res.headers.get('vary'), 'Origin');
    }
  });

  for (const origin of ['http://localhost:5174', 'http://127.0.0.1:5173', 'null']) {
    test(`the origin ${origin} may not exchange a code`, async () => {
      const refused = await preflight(origin);
      assert.equal(refused.headers.get('access-control-allow-origin'), null);

      const res = await postToken('{}', { Origin: origin });
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });
  }
});
