import { after, before, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import axios from 'axios';
import authRouter from './auth';
import { HasuraStub, startHasuraStub } from './test/hasuraStub';

describe('Microsoft OAuth routes (AC8)', () => {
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

    const app = express();
    app.use(authRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    mock.restoreAll();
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

    const insert = hasura.requests.find((r) => r.query.includes('insert_users_one'));
    assert.ok(insert, 'expected a CreateUser request to Hasura');
    assert.doesNotMatch(insert.query, /password/);
    assert.deepEqual(insert.variables, {
      username: 'New User',
      email: 'new@example.com',
      external_id: 'ms-new',
    });
  });
});
