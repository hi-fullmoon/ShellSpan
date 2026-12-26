import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const FOOTER_COMPONENTS = new Set([
  'DialogFooter',
  'AlertDialogFooter',
  'CompactDialogFooter',
  'CompactAlertDialogFooter',
]);

const FOOTER_BUTTON_COMPONENTS = new Set([
  'Button',
  'AlertDialogAction',
  'AlertDialogCancel',
]);

const PROTECTED_SLOT_PRIMITIVES = new Set([
  'InputGroup',
  'Input',
  'Textarea',
  'Checkbox',
  'Switch',
  'ScrollArea',
]);

const DIALOG_SURFACE_PRIMITIVE_FILES = new Set([
  'src/components/ui/dialog.tsx',
  'src/components/ui/alert-dialog.tsx',
  'src/components/ui/compact-dialog.tsx',
  'src/components/ui/compact-alert-dialog.tsx',
]);

const DIALOG_SURFACE_RE = /\bbg-background\b/;
const TEXT_WRAP_RE = /\btext-(?:balance|pretty)\b|text-wrap\s*:\s*(?:balance|pretty)\b/;

function walkFiles(dir, predicate, results = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, predicate, results);
    } else if (predicate(fullPath, entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function getTagNameText(tagName) {
  if (ts.isIdentifier(tagName)) return tagName.text;
  if (ts.isPropertyAccessExpression(tagName)) return tagName.getText();
  return '';
}

function getJsxAttribute(attributes, attrName) {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === attrName) {
      return prop;
    }
  }
  return undefined;
}

function hasSpreadAttribute(attributes) {
  return attributes.properties.some((prop) => ts.isJsxSpreadAttribute(prop));
}

function lineNumber(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function stripCssComments(source) {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, (match) => match.replaceAll(/[^\n]/g, ' '));
}

export function inspectSourceFile(relPath, content, failures) {
  const isCss = relPath.endsWith('.css');
  const isComponentTsx = relPath.startsWith('src/components/') && relPath.endsWith('.tsx');
  const isUiPrimitive = relPath.startsWith('src/components/ui/');

  // Rule 1: Ban text-balance / text-pretty / text-wrap: balance|pretty (WebKit CJK shrink bug)
  if (isCss) {
    const lines = stripCssComments(content).split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (TEXT_WRAP_RE.test(lines[i])) {
        failures.push(
          `${relPath}:${i + 1}: avoid text-balance/text-pretty (causes premature CJK line shrinking in WebKit)`,
        );
      }
    }
    return;
  }

  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  function checkTextWrapLiteral(node) {
    const text = node.text;
    if (typeof text === 'string' && TEXT_WRAP_RE.test(text)) {
      failures.push(
        `${relPath}:${lineNumber(sourceFile, node.getStart(sourceFile))}: avoid text-balance/text-pretty (causes premature CJK line shrinking in WebKit)`,
      );
    }
    if (
      DIALOG_SURFACE_PRIMITIVE_FILES.has(relPath)
      && typeof text === 'string'
      && DIALOG_SURFACE_RE.test(text)
    ) {
      failures.push(
        `${relPath}:${lineNumber(sourceFile, node.getStart(sourceFile))}: shared dialog primitives must use bg-app-surface instead of bg-background`,
      );
    }
  }

  function visit(node, inDialogFooter) {
    let nextInFooter = inDialogFooter;

    if (
      ts.isStringLiteral(node)
      || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      checkTextWrapLiteral(node);
    }

    if (isComponentTsx && ts.isJsxElement(node)) {
      const opening = node.openingElement;
      const tag = getTagNameText(opening.tagName);
      checkOpeningLike(opening, tag, inDialogFooter);
      visit(opening.attributes, inDialogFooter);
      if (FOOTER_COMPONENTS.has(tag)) {
        nextInFooter = true;
      }
      for (const child of node.children) {
        visit(child, nextInFooter);
      }
      return;
    }

    if (isComponentTsx && ts.isJsxSelfClosingElement(node)) {
      const tag = getTagNameText(node.tagName);
      checkOpeningLike(node, tag, inDialogFooter);
      visit(node.attributes, inDialogFooter);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, nextInFooter));
  }

  function checkOpeningLike(element, tag, inDialogFooter) {
    if (!tag) return;
    const isIntrinsic = /^[a-z]/.test(tag);

    // Rule 2: Ban native HTML title attribute on intrinsic JSX elements (use shared Tooltip instead)
    if (isIntrinsic && tag !== 'title' && tag !== 'iframe') {
      const titleAttr = getJsxAttribute(element.attributes, 'title');
      if (titleAttr) {
        failures.push(
          `${relPath}:${lineNumber(sourceFile, titleAttr.getStart(sourceFile))}: native HTML title attribute on <${tag}> is forbidden; use Tooltip + aria-label`,
        );
      }
    }

    // Rule 3: Dialog/AlertDialog footer buttons must declare explicit size=
    if (
      inDialogFooter
      && FOOTER_BUTTON_COMPONENTS.has(tag)
      && !getJsxAttribute(element.attributes, 'size')
      && !hasSpreadAttribute(element.attributes)
    ) {
      failures.push(
        `${relPath}:${lineNumber(sourceFile, element.getStart(sourceFile))}: <${tag}> inside dialog footer must pass an explicit size prop (typically size="sm")`,
      );
    }

    // Rule 4: Do not overwrite data-slot on focus/scroll-critical shared primitives outside src/components/ui/
    if (!isUiPrimitive && PROTECTED_SLOT_PRIMITIVES.has(tag)) {
      const dataSlotAttr = getJsxAttribute(element.attributes, 'data-slot');
      if (dataSlotAttr) {
        failures.push(
          `${relPath}:${lineNumber(sourceFile, dataSlotAttr.getStart(sourceFile))}: do not override data-slot on <${tag}> (breaks global focus/scroll CSS selectors); use a custom data-* attribute`,
        );
      }
    }
  }

  visit(sourceFile, false);
}

export function checkUiConventions(repoRoot) {
  const srcRoot = join(repoRoot, 'src');
  const files = walkFiles(
    srcRoot,
    (_fullPath, name) =>
      (name.endsWith('.tsx') || name.endsWith('.ts') || name.endsWith('.css'))
      && !name.includes('.test.')
      && !name.includes('.spec.'),
  ).sort();

  const failures = [];
  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    const content = readFileSync(fullPath, 'utf8');
    inspectSourceFile(relPath, content, failures);
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const failures = checkUiConventions(repoRoot);
  if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('UI conventions are clean.');
  }
}
