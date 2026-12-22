import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSourceFile } from '../checks/check-ui-conventions.mjs';

test('rejects native HTML title attribute on intrinsic elements but allows custom component title prop and iframe', () => {
  const failures = [];
  inspectSourceFile(
    'src/components/sample.tsx',
    `
      export function Sample() {
        return (
          <>
            <Dialog title="Allowed component prop" />
            <iframe title="Accessible preview frame" />
            <button type="button" title="Forbidden native tooltip">Click</button>
            <div title={dynamicTitle}>Text</div>
          </>
        );
      }
    `,
    failures,
  );
  assert.equal(failures.length, 2);
  assert.match(failures[0], /native HTML title attribute on <button>/);
  assert.match(failures[1], /native HTML title attribute on <div>/);
});

test('rejects text-balance and text-pretty in TSX and CSS while ignoring comments', () => {
  const tsxFailures = [];
  inspectSourceFile(
    'src/components/sample.tsx',
    `
      // Avoid text-pretty in WebKit
      export const A = () => <p className="text-sm text-pretty">hello</p>;
    `,
    tsxFailures,
  );
  assert.equal(tsxFailures.length, 1);
  assert.match(tsxFailures[0], /:3:/);

  const cssFailures = [];
  inspectSourceFile(
    'src/styles/sample.css',
    `
      /* text-pretty in comment is fine */
      .demo { text-wrap: balance; }
    `,
    cssFailures,
  );
  assert.equal(cssFailures.length, 1);
  assert.match(cssFailures[0], /:3:/);
});

test('requires explicit size prop on buttons inside dialog footers', () => {
  const failures = [];
  inspectSourceFile(
    'src/components/sample-dialog.tsx',
    `
      export function SampleDialog() {
        return (
          <DialogFooter>
            <Button variant="secondary">Missing size</Button>
            <Button size="sm" variant="default">Has size</Button>
            <AlertDialogAction>Missing action size</AlertDialogAction>
            <AlertDialogCancel size="sm">Has cancel size</AlertDialogCancel>
          </DialogFooter>
        );
      }
    `,
    failures,
  );
  assert.equal(failures.length, 2);
  assert.match(failures[0], /<Button> inside dialog footer/);
  assert.match(failures[1], /<AlertDialogAction> inside dialog footer/);
});

test('forbids overriding data-slot on focus/scroll-critical primitives outside src/components/ui', () => {
  const failures = [];
  inspectSourceFile(
    'src/components/focus/sample.tsx',
    `
      export function Sample() {
        return (
          <>
            <InputGroup data-slot="custom-search" />
            <InputGroup data-focus-search="true" />
            <ScrollArea className="[&_[data-slot=scroll-area-viewport]]:max-h-60" />
          </>
        );
      }
    `,
    failures,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /do not override data-slot on <InputGroup>/);

  const uiPrimitiveFailures = [];
  inspectSourceFile(
    'src/components/ui/input-group.tsx',
    'export function Demo() { return <InputGroup data-slot="input-group" />; }',
    uiPrimitiveFailures,
  );
  assert.equal(uiPrimitiveFailures.length, 0);
});
