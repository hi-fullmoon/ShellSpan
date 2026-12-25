import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiSkillProposalSeat } from '../workspace/ai-skill-proposal-panel';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import type { AgentSkillProposalView, ResolveSkillProposalInput } from '@/types/agent-skill';

function makeProposal(
  overrides: Partial<AgentSkillProposalView['proposal']> = {},
): AgentSkillProposalView {
  return {
    identity: {
      sessionId: 'session-1',
      turnId: 'turn-1',
      stepId: 'step-1',
      requestId: 'req-1',
      callId: 'call-1',
      proposalId: 'prop-1',
    },
    proposal: {
      mode: 'create',
      scope: 'user',
      workspaceAllowed: true,
      scopeDowngradeReason: null,
      name: 'deploy-orders',
      description: 'Deploy orders service with preflight and rollback checks',
      instructions: '# Deploy Orders\n\n1. Check disk space\n2. Reload systemd\n',
      userInvocable: true,
      disableModelInvocation: true,
      summary: 'Distilled from this deployment session',
      existingContent: null,
      existingFileHash: null,
      overwritesBuiltin: false,
      shadowedByWorkspace: false,
      validationIssues: [],
      ...overrides,
    },
    status: 'pending',
    firstSeq: 10,
    lastSeq: 10,
    timestamp: new Date(1_700_000_000_000).toISOString(),
  };
}

beforeEach(async () => {
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AiSkillProposalSeat', () => {
  it('renders inline card with CardAction review button and saves with one toast', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn<(input: ResolveSkillProposalInput) => Promise<void>>(async () => undefined);
    const { container } = render(
      <AiSkillProposalSeat proposal={makeProposal()} onResolve={onResolve} />,
    );

    const card = container.querySelector('[data-slot="ai-skill-proposal-card"]');
    expect(card).not.toBeNull();
    expect(card?.querySelector('[data-slot="card-action"]')).not.toBeNull();
    expect(screen.getByText('/deploy-orders')).toBeVisible();
    expect(screen.getByText('Global')).toBeVisible();

    // Docked panel shares the approval/question panel shell: bounded height, only the body scrolls on overflow.
    expect(card).toHaveClass('ai-skill-proposal-panel', 'grid', 'min-h-0', 'max-h-[min(560px,60dvh)]', 'grid-rows-[auto_minmax(0,1fr)_auto]');
    expect(card?.querySelector('[data-slot="card-header"]')).toHaveClass('ai-skill-proposal-panel-header', 'shrink-0');
    expect(card?.querySelector('[data-slot="scroll-area"] [data-slot="card-content"]')).not.toBeNull();
    expect(card?.querySelector('[data-slot="card-footer"]')).toHaveClass('ai-skill-proposal-panel-footer', 'shrink-0');
    expect(card?.querySelector('[data-slot="ai-skill-proposal-summary"]')).toHaveClass('line-clamp-2');
    expect(card?.querySelector('[data-slot="ai-skill-proposal-description"]')).toHaveClass('line-clamp-3');
    expect(card?.querySelector('[data-slot="ai-skill-proposal-summary"]')).toHaveTextContent('Distilled from this deployment session');
    // Preview clamps whole lines instead of clipping text mid-line with a fixed height.
    const preview = card?.querySelector('[data-slot="ai-skill-proposal-preview"]');
    expect(preview?.querySelector('pre')?.className).not.toMatch(/max-h-/);
    expect(preview?.querySelector('code')).toHaveClass('line-clamp-4');
    expect(preview?.querySelector('code')?.textContent).toBe('# Deploy Orders\n\n1. Check disk space\n2. Reload systemd');
    expect(card?.querySelector('[data-expand-target]')).toBeNull();
    // Text buttons in the card carry no decorative icons.
    const footer = card?.querySelector('[data-slot="card-footer"]');
    expect(footer?.querySelector('svg')).toBeNull();
    expect(card?.querySelector('[data-slot="card-action"] svg')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Save skill' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0]).toMatchObject({
      action: 'save',
      scope: 'user',
      name: 'deploy-orders',
      disableModelInvocation: true,
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.message).toContain('/deploy-orders');
  });

  it('opens review dialog with readable scope label, height-shrink scroll chain, diff view and no footer border', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn<(input: ResolveSkillProposalInput) => Promise<void>>(async () => undefined);
    render(
      <AiSkillProposalSeat
        proposal={makeProposal({
          mode: 'update',
          existingContent: '---\nname: deploy-orders\ndescription: Old\n---\n\n# Old\n',
          existingFileHash: 'a'.repeat(64),
        })}
        onResolve={onResolve}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Review Diff / Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveClass('ai-skill-proposal-dialog', 'flex', 'flex-col');

    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    expect(footer).toHaveClass('shrink-0');
    expect(footer?.className).not.toContain('border-t');
    expect(footer?.querySelector('svg')).toBeNull();
    const footerButtons = footer ? within(footer as HTMLElement).getAllByRole('button') : [];
    expect(footerButtons).toHaveLength(2);
    for (const button of footerButtons) {
      expect(button).toHaveClass('h-8', 'text-xs');
    }

    // Readable i18n label in Select trigger instead of raw 'user'.
    expect(dialog).toHaveTextContent('User global (~/.shellspan/skills)');
    const diff = dialog.querySelector('[data-slot="ai-skill-proposal-diff"]');
    expect(diff).not.toBeNull();
    // Editor area fills the remaining dialog height and scrolls internally.
    expect(dialog.querySelector('[data-slot="ai-skill-proposal-dialog-body"]')).toHaveClass('flex', 'min-h-full', 'flex-col');
    expect(diff).toHaveClass('min-h-48', 'flex-1', 'basis-0', 'overflow-hidden', 'flex-col');
    // Reuses the shared diff viewer used by tool results and checkpoint rollback.
    expect(diff?.querySelector('[data-ai-tool-view="diff"]')).not.toBeNull();
    expect(dialog.querySelector('[data-slot="toggle-group"]')).toHaveAttribute('data-variant', 'surface');

    await user.click(within(dialog).getByRole('button', { name: /^Edit$/ }));
    expect(dialog.querySelector('textarea[id^="skill-proposal-desc"]')).toHaveClass('resize-none');
    const editor = dialog.querySelector('textarea[id^="skill-proposal-body"]');
    expect(editor).toHaveClass('min-h-48', 'flex-1', 'basis-0', 'resize-none', 'font-mono', 'text-sm', 'leading-6');
    expect(editor).not.toHaveAttribute('rows');
    expect(
      within(dialog).getByRole('checkbox', {
        name: 'Manual /name invocation only (excluded from automatic matching)',
      }),
    ).toBeVisible();
    expect(dialog.textContent).not.toContain('recommended for risky deploys');
  });

  it('blocks saving when redaction issue is present and supports revision request & cancel', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn<(input: ResolveSkillProposalInput) => Promise<void>>(async () => undefined);
    render(
      <AiSkillProposalSeat
        proposal={makeProposal({
          validationIssues: [
            {
              code: 'redactionRequired',
              field: 'instructions',
              message: 'Remove secret token before saving.',
            },
          ],
        })}
        onResolve={onResolve}
      />,
    );

    expect(screen.getByText('Remove secret token before saving.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save skill' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Request changes' }));
    const revisionInput = screen.getByLabelText('Revision notes');
    expect(revisionInput.closest('[data-slot="input-group"]')).toHaveClass('ai-skill-proposal-revision-input');
    expect(revisionInput).toHaveClass('resize-none');
    // Footer switches cleanly into revision mode without stacking duplicate Cancel rows.
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save skill' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible();

    await user.type(
      revisionInput,
      'Remove the token and add rollback check',
    );
    await user.click(screen.getByRole('button', { name: 'Send feedback' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0]).toMatchObject({
      action: 'requestRevision',
      note: 'Remove the token and add rollback check',
    });

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(2));
    expect(onResolve.mock.calls[1]?.[0]).toMatchObject({ action: 'cancel' });
  });

  it('supports Escape to return and Enter to submit revision feedback', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn<(input: ResolveSkillProposalInput) => Promise<void>>(async () => undefined);
    render(<AiSkillProposalSeat proposal={makeProposal()} onResolve={onResolve} />);

    await user.click(screen.getByRole('button', { name: 'Request changes' }));
    const revisionInput = screen.getByLabelText('Revision notes');
    await user.type(revisionInput, 'Keep draft{Shift>}{Enter}{/Shift}second line');
    expect(onResolve).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Revision notes')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save skill' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Request changes' }));
    const reopenedInput = screen.getByLabelText('Revision notes');
    expect(reopenedInput).toHaveValue('Keep draft\nsecond line');
    await user.type(reopenedInput, '{Enter}');
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0]).toMatchObject({
      action: 'requestRevision',
      note: 'Keep draft\nsecond line',
    });
  });

  it('shows save failure in contextual alert without duplicating a toast', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn(async () => {
      throw new Error('SKILL_CONFLICT: changed on disk');
    });
    render(<AiSkillProposalSeat proposal={makeProposal()} onResolve={onResolve} />);

    await user.click(screen.getByRole('button', { name: 'Save skill' }));
    const errorText = await screen.findByText('SKILL_CONFLICT: changed on disk');
    expect(errorText).toBeVisible();
    const errorAlert = errorText.closest('[data-slot="alert"]');
    expect(errorAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(errorAlert).toHaveClass('border-border', 'bg-card');
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('groups multiple blocking issues into a single subtle alert and uses flex scroll contraction in the dialog', async () => {
    const user = userEvent.setup();
    render(
      <AiSkillProposalSeat
        proposal={makeProposal({
          validationIssues: [
            { code: 'invalidName', field: 'name', message: 'Missing required frontmatter field' },
            { code: 'redactionRequired', field: 'instructions', message: 'Secret token detected in instructions' },
          ],
        })}
        onResolve={vi.fn(async () => undefined)}
      />,
    );

    const firstInline = screen.getByText('Missing required frontmatter field');
    const secondInline = screen.getByText('Secret token detected in instructions');
    const inlineAlert = firstInline.closest('[data-slot="alert"]');
    expect(inlineAlert).not.toBeNull();
    expect(secondInline.closest('[data-slot="alert"]')).toBe(inlineAlert);
    expect(inlineAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(inlineAlert).toHaveClass('border-border', 'bg-card');

    await user.click(screen.getByRole('button', { name: 'Edit / Preview' }));
    const dialog = await screen.findByRole('dialog');
    const dialogScrollArea = dialog.querySelector('[data-slot="scroll-area"]');
    expect(dialogScrollArea).toHaveClass('flex', 'min-h-0', 'flex-1', 'flex-col');
    const dialogAlerts = dialog.querySelectorAll('[data-slot="alert"]');
    expect(dialogAlerts).toHaveLength(1);
    expect(dialogAlerts[0]).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(dialogAlerts[0]).toHaveAttribute('data-surface', 'soft');
    expect(dialogAlerts[0]).toHaveClass('rounded-lg', 'border-0', 'bg-muted/70');
  });

  it('ignores backdrop clicks in the proposal edit dialog while allowing Escape to close', async () => {
    const user = userEvent.setup();
    render(<AiSkillProposalSeat proposal={makeProposal()} onResolve={vi.fn(async () => undefined)} />);

    await user.click(screen.getByRole('button', { name: 'Edit / Preview' }));
    await screen.findByRole('dialog');

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('expands and collapses overflowing summary, description, and full instructions in place', async () => {
    const user = userEvent.setup();
    const longSummary = 'Summary line '.repeat(20).trim();
    const longDescription = 'Description detail '.repeat(25).trim();
    const longInstructions = [
      '# Deploy H86',
      '',
      '## Boundaries',
      'Only publish frontend static assets to /xh22sc/H86/web.',
      'Do not touch backend binaries or restart services.',
      'Run preflight checks, stage artifacts, verify checksums, and swap atomically.',
      'Verify HTTP health check immediately after the atomic swap.',
      'Keep timestamped rollback directory intact for fast recovery.',
    ].join('\n');

    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const slot = element.getAttribute('data-slot');
      if (slot === 'ai-skill-proposal-summary' || slot === 'ai-skill-proposal-description') {
        return { lineHeight: '20px' } as CSSStyleDeclaration;
      }
      if (element.tagName === 'CODE' && element.closest('[data-slot="ai-skill-proposal-preview"]')) {
        return { lineHeight: '22px' } as CSSStyleDeclaration;
      }
      return { lineHeight: '' } as CSSStyleDeclaration;
    });

    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot');
      if (slot === 'ai-skill-proposal-summary') return 80;
      if (slot === 'ai-skill-proposal-description') return 100;
      if (this.tagName === 'CODE' && this.closest('[data-slot="ai-skill-proposal-preview"]')) return 176;
      return scrollHeightDescriptor?.get ? scrollHeightDescriptor.get.call(this) : 0;
    });

    const { container } = render(
      <AiSkillProposalSeat
        proposal={makeProposal({
          summary: longSummary,
          description: longDescription,
          instructions: longInstructions,
        })}
        onResolve={vi.fn(async () => undefined)}
      />,
    );

    const summaryEl = container.querySelector('[data-slot="ai-skill-proposal-summary"]')!;
    const descriptionEl = container.querySelector('[data-slot="ai-skill-proposal-description"]')!;
    const instructionsCode = container.querySelector('[data-slot="ai-skill-proposal-preview"] code')!;

    expect(instructionsCode.textContent).toBe(longInstructions);

    const summaryToggle = container.querySelector<HTMLButtonElement>('[data-expand-target="summary"]')!;
    const descriptionToggle = container.querySelector<HTMLButtonElement>('[data-expand-target="description"]')!;
    const instructionsToggle = container.querySelector<HTMLButtonElement>('[data-expand-target="instructions"]')!;

    expect(summaryToggle).toHaveTextContent('Show more');
    expect(descriptionToggle).toHaveTextContent('Show more');
    expect(instructionsToggle).toHaveTextContent('Show more');
    expect(summaryToggle).toHaveAttribute('aria-expanded', 'false');
    expect(summaryToggle).toHaveAttribute('aria-controls', summaryEl.id);
    expect(descriptionToggle).toHaveAttribute('aria-controls', descriptionEl.id);
    expect(instructionsToggle).toHaveAttribute('aria-controls', instructionsCode.id);

    await user.click(summaryToggle);
    expect(summaryEl).toHaveClass('block');
    expect(summaryEl).not.toHaveClass('line-clamp-2');
    expect(summaryToggle).toHaveTextContent('Show less');
    expect(summaryToggle).toHaveAttribute('aria-expanded', 'true');

    await user.click(descriptionToggle);
    expect(descriptionEl).toHaveClass('block');
    expect(descriptionEl).not.toHaveClass('line-clamp-3');
    expect(descriptionToggle).toHaveTextContent('Show less');

    await user.click(instructionsToggle);
    expect(instructionsCode).toHaveClass('block');
    expect(instructionsCode).not.toHaveClass('line-clamp-4');
    expect(instructionsToggle).toHaveTextContent('Show less');

    await user.click(summaryToggle);
    expect(summaryEl).toHaveClass('line-clamp-2');
    expect(summaryToggle).toHaveTextContent('Show more');

    getComputedStyleSpy.mockRestore();
  });
});
