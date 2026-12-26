import { describe, expect, it } from 'vitest';
import { inspectSourceFile } from '../checks/check-ui-conventions.mjs';

describe('ui-conventions check', () => {
  it('rejects native HTML title attribute on intrinsic elements but allows custom component title prop and iframe', () => {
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
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/native HTML title attribute on <button>/);
    expect(failures[1]).toMatch(/native HTML title attribute on <div>/);
  });

  it('rejects text-balance and text-pretty in TSX and CSS while ignoring comments', () => {
    const tsxFailures = [];
    inspectSourceFile(
      'src/components/sample.tsx',
      `
        // Avoid text-pretty in WebKit
        export const A = () => <p className="text-sm text-pretty">hello</p>;
      `,
      tsxFailures,
    );
    expect(tsxFailures).toHaveLength(1);
    expect(tsxFailures[0]).toMatch(/:3:/);

    const cssFailures = [];
    inspectSourceFile(
      'src/styles/sample.css',
      `
        /* text-pretty in comment is fine */
        .demo { text-wrap: balance; }
      `,
      cssFailures,
    );
    expect(cssFailures).toHaveLength(1);
    expect(cssFailures[0]).toMatch(/:3:/);
  });

  it('requires explicit size prop on buttons inside dialog footers', () => {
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
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/<Button> inside dialog footer/);
    expect(failures[1]).toMatch(/<AlertDialogAction> inside dialog footer/);
  });

  it('forbids overriding data-slot on focus/scroll-critical primitives outside src/components/ui', () => {
    const failures = [];
    inspectSourceFile(
      'src/components/agent-workspace/sample.tsx',
      `
        export function Sample() {
          return (
            <>
              <InputGroup data-slot="custom-search" />
              <InputGroup data-agent-workspace-search="true" />
              <ScrollArea className="[&_[data-slot=scroll-area-viewport]]:max-h-60" />
            </>
          );
        }
      `,
      failures,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/do not override data-slot on <InputGroup>/);

    const uiPrimitiveFailures = [];
    inspectSourceFile(
      'src/components/ui/input-group.tsx',
      'export function Demo() { return <InputGroup data-slot="input-group" />; }',
      uiPrimitiveFailures,
    );
    expect(uiPrimitiveFailures).toHaveLength(0);
  });

  it('requires shared dialog primitives to use bg-app-surface instead of bg-background', () => {
    const failures = [];
    inspectSourceFile(
      'src/components/ui/dialog.tsx',
      'export const Demo = () => <div className="border bg-background p-4" />;',
      failures,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/shared dialog primitives must use bg-app-surface instead of bg-background/);

    const okFailures = [];
    inspectSourceFile(
      'src/components/ui/dialog.tsx',
      'export const Demo = () => <div className="border bg-app-surface p-4" />;',
      okFailures,
    );
    expect(okFailures).toHaveLength(0);

    const settingsShellFailures = [];
    inspectSourceFile(
      'src/components/workbench/settings-panel.tsx',
      'export const Demo = () => <DialogContent className="bg-background" />;',
      settingsShellFailures,
    );
    expect(settingsShellFailures).toHaveLength(0);
  });
});
