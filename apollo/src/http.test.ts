import { after, before, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import util from 'util';
import express from 'express';
import { HttpError, asyncHandler, errorHandler } from './http';

describe('asyncHandler and errorHandler', { timeout: 5000 }, () => {
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.get(
      '/http-error',
      asyncHandler(async () => {
        throw new HttpError(503, 'Try again later', new Error('pool exhausted at 10.0.0.5'));
      })
    );
    app.get(
      '/unexpected',
      asyncHandler(async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'id')");
      })
    );
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const get = async (path: string) => {
    const logged = mock.method(console, 'error', () => {});
    try {
      const res = await fetch(`${baseUrl}${path}`);
      return {
        status: res.status,
        body: await res.json(),
        logs: logged.mock.calls.map((call) => util.format(...call.arguments)),
      };
    } finally {
      logged.mock.restore();
    }
  };

  test('an HttpError answers its status and message and logs the cause', async () => {
    const res = await get('/http-error');

    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: 'Try again later' });
    assert.deepEqual(res.logs, [
      'GET /http-error failed: Try again later: pool exhausted at 10.0.0.5',
    ]);
  });

  test('any other rejection answers a generic 500', async () => {
    const res = await get('/unexpected');

    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'Internal server error' });
    assert.match(res.logs[0], /GET \/unexpected failed: Cannot read properties/);
  });
});
