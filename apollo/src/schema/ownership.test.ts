import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApolloError } from 'apollo-server';
import {
  assertNotNull,
  assertNotReferenced,
  assertOwner,
  assertUuid,
  countPhrase,
  getCallerId,
} from './ownership';

const A = '11111111-1111-4111-8111-111111111111';
const claims = (id: unknown) => ({
  user: { sub: id, 'https://hasura.io/jwt/claims': { 'x-hasura-user-id': id } },
});

const hasCode = (code: string) => (err: unknown) => {
  assert.ok(err instanceof ApolloError);
  assert.equal(err.extensions.code, code);
  return true;
};

test('getCallerId rejects a missing user, claim or non-UUID claim as UNAUTHENTICATED', () => {
  assert.throws(() => getCallerId({}), /Not authenticated/);
  assert.throws(() => getCallerId(undefined), hasCode('UNAUTHENTICATED'));
  assert.throws(() => getCallerId({ user: { sub: A } }), /User ID missing in JWT/);
  assert.throws(() => getCallerId(claims('qa')), hasCode('UNAUTHENTICATED'));
  assert.throws(() => getCallerId(claims(42)), hasCode('UNAUTHENTICATED'));
});

test('getCallerId returns the claim lowercased', () => {
  assert.equal(getCallerId(claims(A)), A);
  assert.equal(
    getCallerId(claims('ABCDEF01-2345-4678-89AB-CDEF01234567')),
    'abcdef01-2345-4678-89ab-cdef01234567'
  );
});

test('assertUuid gives BAD_USER_INPUT for a malformed id', () => {
  assert.throws(
    () => assertUuid('abc', 'id'),
    (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'BAD_USER_INPUT');
      assert.equal(err.message, 'id must be a UUID');
      return true;
    }
  );
  assert.doesNotThrow(() => assertUuid(A, 'id'));
});

test('assertOwner gives FORBIDDEN on a mismatch and ignores case', () => {
  assert.throws(
    () => assertOwner('22222222-2222-4222-8222-222222222222', A, 'Not yours'),
    (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'FORBIDDEN');
      assert.equal(err.message, 'Not yours');
      return true;
    }
  );
  // Hex letters, so the two spellings really differ in case.
  const lower = 'abcdef01-2345-4678-89ab-cdef01234567';
  assert.doesNotThrow(() => assertOwner(lower.toUpperCase(), lower, 'Not yours'));
  assert.doesNotThrow(() => assertOwner(lower, lower.toUpperCase(), 'Not yours'));
});

test('assertNotNull rejects an explicit null but allows an omitted field', () => {
  assert.throws(
    () => assertNotNull({ id: A, title: null }, ['title', 'date']),
    (err: unknown) => {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'BAD_USER_INPUT');
      assert.equal(err.message, 'title cannot be null');
      return true;
    }
  );
  assert.doesNotThrow(() => assertNotNull({ id: A, description: null }, ['title', 'date']));
  assert.doesNotThrow(() => assertNotNull({ id: A, title: 'x' }, ['title', 'date']));
});

test('countPhrase pluralises', () => {
  assert.equal(countPhrase(1, 'RSVP'), '1 RSVP');
  assert.equal(countPhrase(2, 'RSVP'), '2 RSVPs');
});

test('assertNotReferenced gives CONFLICT with a correctly pluralised message', () => {
  const message = (refs: [number, string][]) => {
    try {
      assertNotReferenced('User', refs);
    } catch (err) {
      assert.ok(err instanceof ApolloError);
      assert.equal(err.extensions.code, 'CONFLICT');
      return err.message;
    }
    return 'no error';
  };

  assert.equal(message([[1, 'RSVP']]), 'User still has 1 RSVP; delete it first');
  assert.equal(message([[2, 'RSVP']]), 'User still has 2 RSVPs; delete them first');
  assert.equal(
    message([
      [1, 'event'],
      [0, 'RSVP'],
    ]),
    'User still has 1 event; delete it first'
  );
  assert.equal(
    message([
      [1, 'event'],
      [1, 'RSVP'],
    ]),
    'User still has 1 event and 1 RSVP; delete them first'
  );
  assert.equal(
    message([
      [3, 'event'],
      [2, 'RSVP'],
    ]),
    'User still has 3 events and 2 RSVPs; delete them first'
  );
  assert.equal(
    message([
      [0, 'event'],
      [0, 'RSVP'],
    ]),
    'no error'
  );
});
