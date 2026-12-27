import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlockYaml } from './blockYaml';

describe('parseBlockYaml', { timeout: 5000 }, () => {
  test('reads nested mappings, sequences of mappings, scalars and comments', () => {
    const source = [
      '# leading comment',
      'table:',
      '  name: users # trailing comment',
      '  schema: public',
      'select_permissions:',
      '  - role: user',
      '    permission:',
      '      columns:',
      '        - id',
      '        - "email"',
      "        - 'it''s'",
      '      filter: {}',
      '      allow_aggregations: false',
      'empty: []',
    ].join('\n');
    assert.deepEqual(parseBlockYaml(source), {
      table: { name: 'users', schema: 'public' },
      select_permissions: [
        {
          role: 'user',
          permission: {
            columns: ['id', 'email', "it's"],
            filter: {},
            allow_aggregations: false,
          },
        },
      ],
      empty: [],
    });
  });

  test('a quoted value keeps " #" and only a comment may follow it', () => {
    assert.deepEqual(parseBlockYaml('k: "a # b"'), { k: 'a # b' });
    assert.deepEqual(parseBlockYaml("k: 'a # b' # note"), { k: 'a # b' });
    assert.throws(() => parseBlockYaml('k: "a'), /unterminated quote/);
    assert.throws(() => parseBlockYaml('k: "a" b'), /unexpected text after quoted value/);
  });

  test('a key followed only by a comment has no inline value', () => {
    assert.deepEqual(parseBlockYaml('k: # note'), { k: null });
    assert.deepEqual(parseBlockYaml('k: # note\n  x: 1'), { k: { x: '1' } });
    assert.deepEqual(parseBlockYaml('k:\n  - # note\n  - a'), { k: [null, 'a'] });
  });

  test('a nested sequence on one line throws', () => {
    assert.throws(() => parseBlockYaml('- - x'), /unsupported nested sequence/);
    assert.throws(() => parseBlockYaml('k:\n  - -'), /unsupported nested sequence/);
  });

  test('a backslash escape in double quotes throws', () => {
    assert.throws(() => parseBlockYaml('k: "a\\"b"'), /unsupported escape/);
    assert.throws(() => parseBlockYaml('k: "a\\nb"'), /unsupported escape/);
  });

  test('an anchor, alias or tag on a key throws', () => {
    assert.throws(() => parseBlockYaml('&x k: 1'), /unsupported key "&x k"/);
    assert.throws(() => parseBlockYaml('*x: 1'), /unsupported key/);
    assert.throws(() => parseBlockYaml('- &x k: 1'), /unsupported key/);
    assert.throws(() => parseBlockYaml('!tag k: 1'), /unsupported key/);
  });

  test('anchors, aliases, tags, block scalars and flow collections in values still throw', () => {
    for (const value of ['&a x', '*a', '!!str x', '|', '>', '{ a: 1 }', '[a]']) {
      assert.throws(() => parseBlockYaml(`k: ${value}`), /unsupported YAML/, value);
    }
  });
});
