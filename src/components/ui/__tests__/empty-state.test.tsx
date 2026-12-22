import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EmptyState, PanelEmptyState, PanelLoadingState, Spinner } from '../empty-state';

describe('PanelEmptyState', () => {
  it('grows into the available panel height so its content is vertically centered', () => {
    const { container } = render(<PanelEmptyState title="Nothing here" />);

    const panel = container.querySelector('[data-slot="panel-empty-state"]');
    expect(panel).toHaveClass(
      'flex',
      'min-h-0',
      'flex-1',
      'items-center',
      'justify-center',
    );
    expect(panel).not.toHaveClass('h-full');
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });

  it('uses compact, muted typography on small surfaces', () => {
    const { container } = render(<EmptyState title="No matches" size="sm" />);

    expect(container.querySelector('[data-slot="empty-state"]')).toHaveClass('gap-1', 'p-2');
    expect(screen.getByText('No matches')).toHaveClass(
      'text-xs',
      'leading-5',
      'font-normal',
      'text-muted-foreground',
    );
  });

  it('resets action container text color so actions never inherit muted description styling', () => {
    const { container } = render(
      <EmptyState
        title="Unavailable"
        description="Preview unavailable"
        action={<button type="button">Open externally</button>}
      />,
    );

    expect(container.querySelector('[data-slot="empty-state-action"]')).toHaveClass('text-foreground');
  });
});

describe('PanelLoadingState', () => {
  it('grows into the available panel height so its spinner is vertically centered', () => {
    const { container } = render(<PanelLoadingState label="Loading items" />);

    const panel = container.querySelector('[data-slot="panel-loading-state"]');
    expect(panel).toHaveClass(
      'flex',
      'min-h-0',
      'flex-1',
      'flex-col',
      'items-center',
      'justify-center',
      'gap-3',
    );
    expect(panel).not.toHaveClass('h-full');
    expect(screen.getByText('Loading items')).toBeInTheDocument();
  });

  it('allows section-level minimum height overrides', () => {
    const { container } = render(<PanelLoadingState className="min-h-32" />);

    const panel = container.querySelector('[data-slot="panel-loading-state"]');
    expect(panel).toHaveClass('flex', 'flex-1', 'min-h-32');
    expect(panel).not.toHaveClass('min-h-0', 'h-full');
  });

  it('re-exports the unified Spinner primitive with optional numeric size support', () => {
    const { container } = render(<Spinner size={24} />);

    const spinner = container.querySelector('svg[data-slot="spinner"]');
    expect(spinner).not.toBeNull();
    expect(spinner).toHaveClass('animate-spinner', 'motion-reduce:animate-none');
    expect(spinner).toHaveStyle({ width: '24px', height: '24px' });
  });
});
