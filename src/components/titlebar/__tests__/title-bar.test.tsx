import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Platform } from '@/lib/platform';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { TitleBar } from '../title-bar';

const mocks = vi.hoisted(() => ({
  platform: 'windows' as Platform,
}));

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => mocks.platform,
}));

vi.mock('@/hooks/useWindowControls', () => ({
  useWindowControls: () => ({
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    isMaximized: false,
  }),
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe('TitleBar', () => {
  beforeEach(() => {
    mocks.platform = 'windows';
    useAppStore.setState({ activeSection: 'workbench' });
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: false },
    });
  });

  it('keeps the Windows controls flush with the right edge', () => {
    const { container } = render(<TitleBar />);
    const actions = container.querySelector('[data-slot="titlebar-actions"]');
    const closeButton = screen.getByRole('button', { name: 'window.close' });
    const controls = closeButton.parentElement;

    expect(closeButton).toHaveClass('hover:bg-destructive-solid', 'hover:text-destructive-foreground');
    expect(actions).not.toHaveClass('pr-2');
    expect(actions?.lastElementChild).toBe(controls);
  });

  it('retains right padding when macOS window controls are absent', () => {
    mocks.platform = 'macos';

    const { container } = render(<TitleBar />);

    expect(container.querySelector('[data-slot="titlebar-actions"]')).toHaveClass('pr-2');
    expect(screen.queryByRole('button', { name: 'window.close' })).not.toBeInTheDocument();
  });

  it('uses a two-state sidebar icon and tooltip for the terminal agent toggle', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeSection: 'terminal' });

    render(
      <TooltipProvider delay={0}>
        <TitleBar />
      </TooltipProvider>,
    );

    const terminalNav = screen.getByRole('button', { name: 'section.terminal' });
    const agentToggle = screen.getByRole('button', { name: 'ai.terminal.toggle' });

    expect(terminalNav.querySelector('.lucide-square-terminal')).toBeInTheDocument();
    expect(agentToggle.querySelector('.lucide-square-terminal')).not.toBeInTheDocument();
    expect(agentToggle).toHaveClass('[&_svg]:size-4', 'text-app-text-soft', 'hover:text-app-text-soft');

    const icon = agentToggle.querySelector('[data-slot="sidebar-toggle-icon"]');
    expect(icon).toHaveAttribute('data-open', 'false');
    expect(agentToggle.querySelector('[data-slot="sidebar-toggle-line"]')).toBeInTheDocument();
    expect(agentToggle.querySelector('[data-slot="sidebar-toggle-fill"]')).not.toBeInTheDocument();

    await user.hover(agentToggle);

    const terminalTooltip = (await screen.findByText('ai.terminal.toggle')).closest('[data-slot="tooltip-content"]');
    expect(terminalTooltip).toBeInTheDocument();
    expect(terminalTooltip?.querySelector('[data-slot="kbd"]')).toBeInTheDocument();

    await user.click(agentToggle);

    expect(agentToggle).toHaveAttribute('aria-pressed', 'true');
    expect(agentToggle.querySelector('[data-slot="sidebar-toggle-icon"]')).toHaveAttribute('data-open', 'true');
    expect(agentToggle.querySelector('[data-slot="sidebar-toggle-line"]')).not.toBeInTheDocument();
    expect(agentToggle.querySelector('[data-slot="sidebar-toggle-fill"]')).toBeInTheDocument();
  });

  it('uses the same two-state sidebar icon and tooltip for the workbench ask toggle', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeSection: 'workbench' });

    render(
      <TooltipProvider delay={0}>
        <TitleBar />
      </TooltipProvider>,
    );

    const askToggle = screen.getByRole('button', { name: 'ai.workbench.toggle' });

    expect(askToggle.querySelector('[data-slot="sidebar-toggle-icon"]')).toHaveAttribute('data-open', 'false');
    expect(askToggle.querySelector('[data-slot="sidebar-toggle-line"]')).toBeInTheDocument();
    expect(askToggle.querySelector('[data-slot="sidebar-toggle-fill"]')).not.toBeInTheDocument();

    await user.hover(askToggle);

    const workbenchTooltip = (await screen.findByText('ai.workbench.toggle')).closest('[data-slot="tooltip-content"]');
    expect(workbenchTooltip).toBeInTheDocument();
    expect(workbenchTooltip?.querySelector('[data-slot="kbd"]')).toBeInTheDocument();

    await user.click(askToggle);

    expect(askToggle).toHaveAttribute('aria-pressed', 'true');
    expect(askToggle.querySelector('[data-slot="sidebar-toggle-icon"]')).toHaveAttribute('data-open', 'true');
    expect(askToggle.querySelector('[data-slot="sidebar-toggle-line"]')).not.toBeInTheDocument();
    expect(askToggle.querySelector('[data-slot="sidebar-toggle-fill"]')).toBeInTheDocument();
  });
});
