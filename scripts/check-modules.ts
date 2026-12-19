import { globSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const DIAGNOSTICS = ['failure.ts', 'log.ts'];
const SHARED = [...DIAGNOSTICS, 'config.ts', 'request-id.ts', 'turn.ts', 'version.ts'];
const RUNTIME = ['actor/runtime.ts', 'actor/types.ts'];
const ALLOWED = new Map([
  ['actor', DIAGNOSTICS],
  ['agent', [...RUNTIME, ...SHARED]],
  ['server', ['agent', 'actor', 'protocol.ts', ...SHARED]],
  ['cli', ['protocol.ts', ...SHARED]],
  ['main.ts', ['server', ...SHARED]],
  ['protocol.ts', [...RUNTIME, ...SHARED]],
  ['config.ts', SHARED],
  ['request-id.ts', SHARED],
  ['turn.ts', SHARED],
  ['version.ts', SHARED],
  ['failure.ts', DIAGNOSTICS],
  ['log.ts', DIAGNOSTICS],
]);

function sourcePath(file: string) {
  return relative('src', file).split(sep).join('/');
}

function isTypeOnly(node: ts.Node) {
  if (ts.isImportDeclaration(node)) {
    return node.importClause?.isTypeOnly;
  }
  return ts.isImportTypeNode(node) || (ts.isExportDeclaration(node) && node.isTypeOnly);
}

function isAllowed(file: string, specifier: string, node: ts.Node) {
  const owner = sourcePath(file).split('/')[0] ?? '';
  if (specifier === 'node:sqlite') {
    return ['actor', 'agent', 'server'].includes(owner);
  }
  if (!specifier.startsWith('.')) {
    return !isAbsolute(specifier) && !specifier.startsWith('file:');
  }
  if (!specifier.endsWith('.ts') || (owner === 'protocol.ts' && !isTypeOnly(node))) {
    return false;
  }
  const target = sourcePath(resolve(dirname(file), specifier));
  const moduleName = target.split('/')[0] ?? '';
  const allowed = ALLOWED.get(owner) ?? [];
  return owner === moduleName || allowed.includes(moduleName) || allowed.includes(target);
}

function moduleSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return node.arguments[0];
  }
  return;
}

export function checkModule(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const errors: string[] = [];
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    const flags = statement.declarationList.flags;
    if (!(flags & (ts.NodeFlags.Const | ts.NodeFlags.Using))) {
      const { line } = tree.getLineAndCharacterOfPosition(statement.getStart(tree));
      errors.push(`${file}:${line + 1} Move mutable state out of module scope and into its owner.`);
    }
  }

  function visit(node: ts.Node) {
    const specifier = moduleSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier) && !isAllowed(file, specifier.text, node)) {
      const { line } = tree.getLineAndCharacterOfPosition(specifier.getStart(tree));
      errors.push(
        `${file}:${line + 1} Forbidden import ${specifier.text}. See docs/development.md#module-boundaries`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

if (import.meta.main) {
  const ERRORS = globSync('src/**/*.ts').flatMap((file) =>
    checkModule(file, readFileSync(file, 'utf8')),
  );
  if (ERRORS.length > 0) {
    process.stderr.write(`${ERRORS.join('\n')}\n`);
    process.exitCode = 1;
  }
}
