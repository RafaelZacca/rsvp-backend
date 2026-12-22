import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

// Module specifiers a file loads when it starts: import/export ... from, import x = require(),
// and require() calls anywhere. Type-only imports are erased by the compiler, so they don't count.
// import() is left out on purpose: it loads later, once called.
function staticImports(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      found.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      found.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      found.push((node.moduleReference.expression as ts.StringLiteral).text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// The stop and error handlers must be in place before the app and its packages load (a stop
// during startup must still exit cleanly). Anything index.ts or lifecycle.ts imports statically
// loads before the handlers, so these tests keep that list short.
describe('boot order', { timeout: 5000 }, () => {
  test('index.ts statically imports only ./lifecycle', () => {
    assert.deepEqual(staticImports(path.join(__dirname, 'index.ts')), ['./lifecycle']);
  });

  test('lifecycle.ts imports only Node built-ins', () => {
    for (const specifier of staticImports(path.join(__dirname, 'lifecycle.ts'))) {
      assert.match(specifier, /^node:/, `lifecycle.ts imports ${specifier}`);
    }
  });
});
