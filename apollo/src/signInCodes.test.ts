import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE_TTL_MS, MAX_CODES, createSignInCode, takeSignIn } from './signInCodes';

const signIn = (id: string) => ({
  user: { id, username: id, email: null },
  codeChallenge: 'challenge',
});

describe('one-time sign-in codes', { timeout: 5000 }, () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  });

  afterEach(() => {
    // Expire what a test left behind: the store is shared by the whole file.
    mock.timers.tick(CODE_TTL_MS + 1);
    takeSignIn(createSignInCode(signIn('last')));
    mock.timers.reset();
  });

  test('a code is 256 random bits and gives its sign-in once', () => {
    const code = createSignInCode(signIn('u-1'));

    assert.match(code, /^[\w-]{43}$/);
    assert.notEqual(createSignInCode(signIn('u-1')), code);
    assert.equal(takeSignIn(code)?.user.id, 'u-1');
    assert.equal(takeSignIn(code), undefined);
  });

  test('a code lasts 60 seconds', () => {
    const [first, second] = [createSignInCode(signIn('u-1')), createSignInCode(signIn('u-2'))];

    mock.timers.tick(60_000);
    assert.equal(takeSignIn(first)?.user.id, 'u-1');
    mock.timers.tick(1);
    assert.equal(takeSignIn(second), undefined);
  });

  test('a full store drops its oldest code and keeps the rest', () => {
    const codes = Array.from({ length: MAX_CODES }, (_, i) => createSignInCode(signIn(`u-${i}`)));

    const extra = createSignInCode(signIn('extra'));

    assert.equal(takeSignIn(codes[0]), undefined);
    assert.equal(takeSignIn(codes[1])?.user.id, 'u-1');
    assert.equal(takeSignIn(codes[MAX_CODES - 1])?.user.id, `u-${MAX_CODES - 1}`);
    assert.equal(takeSignIn(extra)?.user.id, 'extra');
  });

  test('creating a code deletes the expired ones and keeps the live ones', () => {
    const expired = [createSignInCode(signIn('u-1')), createSignInCode(signIn('u-2'))];
    mock.timers.tick(CODE_TTL_MS);
    const live = createSignInCode(signIn('u-3'));
    mock.timers.tick(1);

    // An expired code is refused whether or not it is still stored, so watch the deletions.
    const deleted = mock.method(Map.prototype, 'delete');
    try {
      createSignInCode(signIn('u-4'));
    } finally {
      deleted.mock.restore();
    }

    const keys = deleted.mock.calls.map((call) => call.arguments[0]);
    assert.deepEqual(
      [...expired, live].filter((code) => keys.includes(code)),
      expired
    );
    assert.equal(takeSignIn(live)?.user.id, 'u-3');
  });
});
