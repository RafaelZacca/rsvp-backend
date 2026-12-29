import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { buildContext } from './context';
import { createSignInState } from './signInState';

const SECRET = 'test-jwt-secret';
const claims = { sub: 'user-1', 'https://hasura.io/jwt/claims': { 'x-hasura-user-id': 'user-1' } };
const request = (authorization?: string) => ({
  req: { headers: authorization === undefined ? {} : { authorization } },
});

describe('GraphQL context', { timeout: 5000 }, () => {
  let previousSecret: string | undefined;
  before(() => {
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = SECRET;
  });
  after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  test('a valid Bearer token gives the claims and the token, which resolvers forward to Hasura', () => {
    const token = jwt.sign(claims, SECRET);
    const { iat } = jwt.decode(token) as jwt.JwtPayload;
    assert.deepEqual(buildContext(request(`Bearer ${token}`)), { user: { ...claims, iat }, token });
  });

  test('no Authorization header gives an empty context', () => {
    assert.deepEqual(buildContext(request()), {});
  });

  test('an empty Bearer value gives an empty context', () => {
    assert.deepEqual(buildContext(request('Bearer ')), {});
  });

  test('a malformed token gives an empty context', () => {
    assert.deepEqual(buildContext(request('Bearer not-a-jwt')), {});
  });

  test('a token signed with another key gives an empty context', () => {
    assert.deepEqual(buildContext(request(`Bearer ${jwt.sign(claims, 'another-key')}`)), {});
  });

  test('an expired token gives an empty context', () => {
    const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    assert.deepEqual(buildContext(request(`Bearer ${expired}`)), {});
  });

  test('a sign-in state gives an empty context', () => {
    assert.deepEqual(
      buildContext(request(`Bearer ${createSignInState('A'.repeat(43)).state}`)),
      {}
    );
  });

  test("a token with the state's audience among others gives an empty context", () => {
    const audience = ['another-audience', 'google-sign-in-state'];
    const token = jwt.sign(claims, SECRET, { audience });
    assert.deepEqual(buildContext(request(`Bearer ${token}`)), {});
  });

  test('an access token with another audience still gives the claims', () => {
    const token = jwt.sign(claims, SECRET, { audience: 'another-audience' });
    assert.equal((buildContext(request(`Bearer ${token}`)).user as jwt.JwtPayload).sub, 'user-1');
  });
});
