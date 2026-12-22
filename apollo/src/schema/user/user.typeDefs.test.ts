import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildASTSchema, GraphQLObjectType, parse, validate } from 'graphql';
import { typeDefs } from '../index';

const schema = buildASTSchema(typeDefs);

const argsOf = (field: string) =>
  schema
    .getMutationType()!
    .getFields()
    [field].args.map((arg) => `${arg.name}: ${arg.type.toString()}`);

const errorsFor = (source: string) => validate(schema, parse(source)).map((e) => e.message);

test('User type exposes exactly id, username, email and external_id (AC1)', () => {
  const user = schema.getType('User') as GraphQLObjectType;
  assert.deepEqual(Object.keys(user.getFields()), ['id', 'username', 'email', 'external_id']);
});

test('updateUser takes only id, username and email (RSVP-001 AC2, RSVP-002 AC9)', () => {
  assert.deepEqual(argsOf('updateUser'), ['id: ID!', 'username: String', 'email: String']);
});

test('createUser is not part of the public schema (RSVP-002 AC7)', () => {
  assert.ok(!('createUser' in schema.getMutationType()!.getFields()));
  for (const source of [
    'mutation { createUser(username: "a", email: "a@b.c", external_id: "x") { id } }',
    'mutation { createUser(username: "a", password: "x") { id } }',
  ]) {
    const errors = errorsFor(source);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Cannot query field "createUser" on type "Mutation"\./);
  }
});

test('passing external_id to updateUser fails validation (RSVP-002 AC9)', () => {
  assert.deepEqual(errorsFor('mutation { updateUser(id: "1", external_id: "z") { id } }'), [
    'Unknown argument "external_id" on field "Mutation.updateUser".',
  ]);
});

test('selecting password on users fails validation (AC3)', () => {
  assert.deepEqual(errorsFor('{ users { id password } }'), [
    'Cannot query field "password" on type "User".',
  ]);
});

test('passing password to updateUser fails validation (AC6)', () => {
  assert.deepEqual(errorsFor('mutation { updateUser(id: "1", password: "x") { id } }'), [
    'Unknown argument "password" on field "Mutation.updateUser".',
  ]);
});

test('queries and mutations without password still validate (AC4, AC7)', () => {
  assert.deepEqual(errorsFor('{ users { id username email external_id } }'), []);
  assert.deepEqual(
    errorsFor('mutation { updateUser(id: "1", username: "b") { id username email external_id } }'),
    []
  );
});
