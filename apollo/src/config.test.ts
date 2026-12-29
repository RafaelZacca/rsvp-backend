import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { getApolloConfig, getWebAppUrl } from './config';

const NAMES = ['NODE_ENV', 'APOLLO_INTROSPECTION', 'APOLLO_LANDING_PAGE', 'WEB_APP_URL'];
const saved = NAMES.map((name) => [name, process.env[name]] as const);

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('getWebAppUrl', () => {
  const valid: [string | undefined, string, string][] = [
    [undefined, 'http://localhost:5173', 'http://localhost:5173'],
    ['', 'http://localhost:5173', 'http://localhost:5173'],
    ['  ', 'http://localhost:5173', 'http://localhost:5173'],
    ['http://localhost:5174', 'http://localhost:5174', 'http://localhost:5174'],
    ['http://localhost:5174/', 'http://localhost:5174', 'http://localhost:5174'],
    [
      'HTTPS://RSVP.example.com:443/app/',
      'https://rsvp.example.com/app',
      'https://rsvp.example.com',
    ],
  ];

  for (const [value, url, origin] of valid) {
    test(`${JSON.stringify(value)} gives ${url}`, () => {
      if (value === undefined) delete process.env.WEB_APP_URL;
      else process.env.WEB_APP_URL = value;

      assert.deepEqual(getWebAppUrl(), { url, origin });
    });
  }

  for (const value of [
    'localhost:5173',
    '/app',
    '//localhost:5173',
    'http:localhost:5173',
    'ftp://localhost',
    'javascript:alert(1)',
    'http://',
    'http://localhost:99999',
    'http://localhost:5173?',
    'http://localhost:5173/?a=1',
    'http://localhost:5173/#',
    'http://ana@localhost:5173',
    'http://:pass@localhost:5173',
    'http://localhost:5173,http://localhost:5174',
  ]) {
    test(`${value} is refused with a message that names the setting`, () => {
      process.env.WEB_APP_URL = value;

      assert.throws(getWebAppUrl, (err: Error) => {
        assert.match(err.message, /^Invalid value for WEB_APP_URL\. /);
        assert.ok(!err.message.includes(value));
        return true;
      });
    });
  }
});

describe('getApolloConfig', () => {
  test('both features are on outside production and off in production', () => {
    delete process.env.APOLLO_INTROSPECTION;
    delete process.env.APOLLO_LANDING_PAGE;
    delete process.env.NODE_ENV;
    assert.deepEqual(getApolloConfig(), { introspection: true, landingPage: true });

    process.env.NODE_ENV = 'production';
    assert.deepEqual(getApolloConfig(), { introspection: false, landingPage: false });
  });

  test('a flag overrides the default, and any other value is refused', () => {
    process.env.APOLLO_INTROSPECTION = 'FALSE';
    process.env.APOLLO_LANDING_PAGE = '1';
    assert.deepEqual(getApolloConfig(), { introspection: false, landingPage: true });

    process.env.APOLLO_LANDING_PAGE = 'yes';
    assert.throws(getApolloConfig, /Invalid value for APOLLO_LANDING_PAGE/);
  });
});
