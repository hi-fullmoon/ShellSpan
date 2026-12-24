import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionPreflightDialog } from '../connection-preflight-dialog';
import type { ConnectionPreflightResult } from '@/types';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const unknownKeyResult: ConnectionPreflightResult = {
  operationId: 'connection-preflight-test',
  status: 'attention',
  checkedAt: 1,
  steps: [
    {
      id: 'hostKey',
      status: 'warning',
      detail: 'Unknown host key',
      host: 'server.example.com',
      port: 22,
      fingerprint: 'SHA256:abc',
      trustable: true,
    },
    {
      id: 'authentication',
      status: 'blocked',
      detail: 'Authentication was not attempted.',
      trustable: false,
    },
  ],
};

describe('ConnectionPreflightDialog', () => {
  it('shows authentication as blocked and requires explicit host-key trust', () => {
    const onTrust = vi.fn();
    render(
      <ConnectionPreflightDialog
        open={true}
        result={unknownKeyResult}
        checking={false}
        onClose={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onTrust={onTrust}
      />,
    );

    expect(screen.getByText('connection.preflight.status.blocked')).toBeInTheDocument();
    expect(screen.getByText('Authentication was not attempted.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'connection.preflight.trust' }));
    expect(onTrust).toHaveBeenCalledWith(
      'server.example.com',
      22,
      'SHA256:abc',
    );
  });

  it('renders expected direct steps and operation ID upfront while checking to avoid height jump', () => {
    const onCancel = vi.fn();
    render(
      <ConnectionPreflightDialog
        open={true}
        checking={true}
        operationId="connection-preflight-running"
        targetEndpoint={{ host: '172.16.0.99', port: 22 }}
        onClose={vi.fn()}
        onCancel={onCancel}
        onRetry={vi.fn()}
        onTrust={vi.fn()}
      />,
    );

    expect(screen.getByText('connection.preflight.step.dns')).toBeInTheDocument();
    expect(screen.getByText('connection.preflight.step.tcp')).toBeInTheDocument();
    expect(screen.getByText('connection.preflight.step.hostKey')).toBeInTheDocument();
    expect(screen.getByText('connection.preflight.step.authentication')).toBeInTheDocument();
    expect(screen.getAllByText('connection.preflight.status.pending')).toHaveLength(4);
    expect(screen.getAllByText('172.16.0.99:22')).toHaveLength(4);
    expect(screen.getByText('connection-preflight-running')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders all 7 jump-host steps while checking when jump host is enabled', () => {
    render(
      <ConnectionPreflightDialog
        open={true}
        checking={true}
        useJumpHost={true}
        targetEndpoint={{ host: 'target.internal', port: 22 }}
        jumpEndpoint={{ host: 'bastion.example.com', port: 2222 }}
        onClose={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onTrust={vi.fn()}
      />,
    );

    expect(screen.getAllByText('connection.preflight.status.pending')).toHaveLength(7);
    expect(screen.getByText('connection.preflight.step.jumpHostKey')).toBeInTheDocument();
    expect(screen.getByText('connection.preflight.step.jumpAuthentication')).toBeInTheDocument();
    expect(screen.getByText('connection.preflight.step.jumpTunnel')).toBeInTheDocument();
    expect(screen.getAllByText('bastion.example.com:2222')).toHaveLength(4);
    expect(screen.getAllByText('target.internal:22')).toHaveLength(3);
    const card = document.querySelector('[data-slot="preflight-card"]');
    expect(card).toHaveClass('shrink-0');
  });

  it('preserves previous step rows dimmed and disables trust action while re-running', () => {
    render(
      <ConnectionPreflightDialog
        open={true}
        result={unknownKeyResult}
        checking={true}
        operationId="connection-preflight-rerun"
        onClose={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onTrust={vi.fn()}
      />,
    );

    expect(screen.getByText('connection.preflight.checking')).toBeInTheDocument();
    expect(screen.getByText('Unknown host key')).toBeInTheDocument();
    expect(screen.getByText('connection-preflight-rerun')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'connection.preflight.trust' })).toBeDisabled();
    expect(screen.getByRole('list')).toHaveClass('opacity-60');
  });
});
