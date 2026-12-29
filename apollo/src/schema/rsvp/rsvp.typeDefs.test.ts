import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildASTSchema, parse, validate } from 'graphql';
import { typeDefs } from '../index';

const schema = buildASTSchema(typeDefs);

const argsOf = (field: string) =>
  schema
    .getMutationType()!
    .getFields()
    [field].args.map((arg) => `${arg.name}: ${arg.type.toString()}`);

const errorsFor = (source: string) => validate(schema, parse(source)).map((e) => e.message);

test('createRsvp takes only event_id and status (AC4)', () => {
  assert.deepEqual(argsOf('createRsvp'), ['event_id: ID!', 'status: String!']);
});

test('passing user_id to createRsvp fails validation (AC4)', () => {
  assert.deepEqual(
    errorsFor('mutation { createRsvp(user_id: "x", event_id: "y", status: "accepted") { id } }'),
    ['Unknown argument "user_id" on field "Mutation.createRsvp".']
  );
  assert.deepEqual(
    errorsFor('mutation { createRsvp(event_id: "y", status: "accepted") { id user_id } }'),
    []
  );
});
