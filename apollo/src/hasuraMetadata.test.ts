import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import path from 'path';
import { parseBlockYaml, YamlValue } from './test/blockYaml';

// Guards for the user role's permissions in the Hasura metadata (hasura/metadata). Hasura is
// what keeps one user out of another's data, so these properties must not regress silently.

type Permission = { role: string; permission: { [key: string]: YamlValue } };
type TableMetadata = {
  table: { name: string; schema: string };
  insert_permissions?: Permission[];
  select_permissions?: Permission[];
  update_permissions?: Permission[];
  delete_permissions?: Permission[];
};

const TABLES_DIR = path.join(__dirname, '../../hasura/metadata/databases/default/tables');
const COLUMN_PERMISSIONS = [
  'insert_permissions',
  'select_permissions',
  'update_permissions',
] as const;

const readYaml = (file: string) =>
  parseBlockYaml(readFileSync(path.join(TABLES_DIR, file), 'utf8'));

// tables.yaml lists every tracked table as `- "!include <file>"`, so new tables are covered too.
const tables: TableMetadata[] = (readYaml('tables.yaml') as string[]).map((entry) => {
  const file = entry.match(/^!include (\S+)$/)?.[1];
  assert.ok(file, `unexpected tables.yaml entry: ${entry}`);
  return readYaml(file) as unknown as TableMetadata;
});

const table = (name: string) => {
  const found = tables.find((t) => t.table.schema === 'public' && t.table.name === name);
  assert.ok(found, `public.${name} is not tracked`);
  return found;
};

const userPermission = (name: string, kind: (typeof COLUMN_PERMISSIONS)[number]) => {
  const permission = table(name)[kind]?.find((p) => p.role === 'user')?.permission;
  assert.ok(permission, `public.${name} has no ${kind} for the user role`);
  return permission;
};

const columnsOf = (permission: { [key: string]: YamlValue }) => {
  // An explicit list only: Hasura's "*" would grant every column, including a password column
  // if one were ever added back, and the test below could not see it.
  assert.ok(Array.isArray(permission.columns), `columns must be an explicit list`);
  return permission.columns as string[];
};

describe('Hasura metadata: user role permissions (AC2, AC3)', { timeout: 5000 }, () => {
  test('the events, rsvps and users tables are tracked with user role permissions', () => {
    for (const name of ['events', 'rsvps', 'users']) {
      assert.ok(userPermission(name, 'select_permissions'), name);
    }
  });

  test('password is in no permission column list of any table', () => {
    for (const t of tables) {
      for (const kind of COLUMN_PERMISSIONS) {
        for (const { role, permission } of t[kind] ?? []) {
          assert.ok(
            !columnsOf(permission).includes('password'),
            `${t.table.name} ${kind} for ${role} exposes password`
          );
        }
      }
    }
  });

  test('users has no insert permission: accounts are created only by the sign-in flow', () => {
    assert.equal(table('users').insert_permissions, undefined);
  });

  for (const [name, column] of [
    ['events', 'creator_id'],
    ['rsvps', 'user_id'],
  ] as const) {
    test(`${name} inserts preset ${column} from the session and don't accept it as input`, () => {
      const insert = userPermission(name, 'insert_permissions');
      const set = insert.set as { [key: string]: YamlValue } | undefined;
      assert.equal(String(set?.[column]).toLowerCase(), 'x-hasura-user-id');
      assert.ok(!columnsOf(insert).includes(column), `${column} is an insert column`);
    });
  }

  test('users can only insert or update an RSVP with an answer, not pending', () => {
    for (const kind of ['insert_permissions', 'update_permissions'] as const) {
      const check = userPermission('rsvps', kind).check as { [key: string]: YamlValue };
      assert.deepEqual(check.status, { _in: ['accepted', 'declined', 'maybe'] }, kind);
    }
  });

  test('users cannot insert an RSVP to an event they created', () => {
    const check = userPermission('rsvps', 'insert_permissions').check as {
      [key: string]: YamlValue;
    };
    assert.deepEqual(check.event, { creator_id: { _neq: 'X-Hasura-User-Id' } });
  });
});
