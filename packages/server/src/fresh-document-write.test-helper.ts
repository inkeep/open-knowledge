import { Node, SyntaxKind } from 'ts-morph';

const IMMEDIATE_CONTEXTS = new Set([
  SyntaxKind.VariableDeclaration,
  SyntaxKind.VariableDeclarationList,
  SyntaxKind.VariableStatement,
  SyntaxKind.ExpressionStatement,
  SyntaxKind.ReturnStatement,
  SyntaxKind.Block,
  SyntaxKind.TryStatement,
]);

const CALLABLE_CONTEXTS = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
]);

export function isFreshDocumentWrite(call: Node): boolean {
  if (!Node.isCallExpression(call)) return false;
  const document = call.getArguments()[1];
  if (!document || !Node.isIdentifier(document)) return false;
  const declaration = document.getSymbol()?.getDeclarations().find(Node.isVariableDeclaration);
  if (!declaration) return false;
  const statement = declaration.getParent()?.getParent();
  if (!statement || !Node.isVariableStatement(statement)) return false;
  if (statement.getDeclarations().length !== 1) return false;
  const block = statement.getParent();
  if (!Node.isBlock(block) && !Node.isSourceFile(block)) return false;
  let child: Node = call;
  let context = call.getParent();
  while (context !== block) {
    if (!context || !IMMEDIATE_CONTEXTS.has(context.getKind())) return false;
    if (Node.isBlock(context) && context.getStatements()[0] !== child) return false;
    if (Node.isTryStatement(context) && context.getTryBlock() !== child) return false;
    if (Node.isVariableDeclarationList(context) && context.getDeclarations().length !== 1)
      return false;
    child = context;
    context = context.getParent();
  }
  const statements = block.getStatements();
  if (statements[statements.indexOf(statement) + 1] !== child) return false;
  const initializer = declaration?.getInitializer();
  if (!initializer || !Node.isNewExpression(initializer)) return false;
  if (initializer.getArguments().length !== 1) return false;
  const callee = initializer.getExpression();
  if (!Node.isIdentifier(callee)) return false;
  const imported = callee.getSymbol()?.getDeclarations().find(Node.isImportSpecifier);
  if (
    imported?.getName() !== 'Document' ||
    imported.getImportDeclaration().getModuleSpecifierValue() !== '@hocuspocus/server'
  )
    return false;
  if (
    call
      .getArguments()
      .slice(2)
      .some(
        (argument) =>
          Node.isCallExpression(argument) ||
          Node.isNewExpression(argument) ||
          argument.getDescendantsOfKind(SyntaxKind.CallExpression).length > 0 ||
          argument.getDescendantsOfKind(SyntaxKind.NewExpression).length > 0 ||
          (Node.isIdentifier(argument) && argument.getText() === document.getText()) ||
          argument
            .getDescendantsOfKind(SyntaxKind.Identifier)
            .some((reference) => reference.getText() === document.getText()),
      )
  )
    return false;
  const owner = declaration.getFirstAncestor((ancestor) =>
    CALLABLE_CONTEXTS.has(ancestor.getKind()),
  );
  return !call
    .getSourceFile()
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .some(
      (reference) =>
        reference.getText() === document.getText() &&
        ((reference.getStart() >= declaration.getEnd() && reference.getStart() < call.getStart()) ||
          reference.getFirstAncestor((ancestor) => CALLABLE_CONTEXTS.has(ancestor.getKind())) !==
            owner),
    );
}
