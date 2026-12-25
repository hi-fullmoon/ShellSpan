import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Alert, AlertDescription, AlertTitle } from '../alert';
import { InfoIcon } from 'lucide-react';

describe('Alert compact typography', () => {
  it.each(['default', 'sm', 'xs'] as const)('colors the info icon without changing text at size %s', size => {
    render(<Alert variant="info" size={size}><InfoIcon /><AlertDescription>操作提示</AlertDescription></Alert>);
    expect(screen.getByRole('alert')).toHaveClass('*:[svg]:text-primary', 'text-foreground');
    expect(screen.getByRole('alert')).not.toHaveClass('*:[svg]:text-current');
  });

  it.each([
    ['info', '*:[svg]:text-primary'],
    ['warning', '*:[svg]:text-app-warning'],
    ['destructiveSubtle', '*:[svg]:text-destructive'],
  ] as const)('uses a neutral card surface with semantic icon tint for %s', (variant, iconClass) => {
    render(
      <Alert variant={variant}>
        <InfoIcon aria-hidden="true" />
        <AlertTitle>提示标题</AlertTitle>
        <AlertDescription>提示正文</AlertDescription>
      </Alert>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-variant', variant);
    expect(alert).toHaveAttribute('data-surface', 'card');
    expect(alert).toHaveClass('bg-card', 'border-border', 'text-foreground', iconClass);
    expect(alert).not.toHaveClass('bg-destructive/5', 'bg-app-warning/10', 'bg-primary/10');
  });

  it('supports a borderless soft surface for in-dialog notices', () => {
    render(
      <Alert variant="destructiveSubtle" surface="soft">
        <InfoIcon aria-hidden="true" />
        <AlertTitle>提示标题</AlertTitle>
        <AlertDescription>提示正文</AlertDescription>
      </Alert>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(alert).toHaveAttribute('data-surface', 'soft');
    expect(alert).toHaveClass('rounded-lg', 'border-0', 'bg-muted/70', 'dark:bg-muted/85', '*:[svg]:text-destructive');
    expect(alert).not.toHaveClass('bg-card', 'border-border');
  });

  it('uses comfortable horizontal padding on compact soft notices while staying compact vertically', () => {
    render(
      <Alert variant="warning" surface="soft" size="sm">
        <InfoIcon aria-hidden="true" />
        <AlertDescription>紧凑提示</AlertDescription>
      </Alert>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-surface', 'soft');
    expect(alert).toHaveAttribute('data-size', 'sm');
    expect(alert).toHaveClass('px-2.5', 'py-1.5', 'border-0', 'bg-muted/70');
  });

  it.each(['default', 'sm', 'xs'] as const)('uses a 4px icon gap at size %s', size => {
    render(<Alert size={size}><InfoIcon /><AlertDescription>操作提示</AlertDescription></Alert>);
    expect(screen.getByRole('alert')).toHaveClass('has-[>svg]:gap-x-1');
  });

  it.each(['sm', 'xs'] as const)('keeps %s text in its natural line box', size => {
    render(<Alert size={size}>
      <AlertTitle>操作提示</AlertTitle>
      <AlertDescription>发送后会在当前终端新建续接会话，旧命令不会自动重试。</AlertDescription>
    </Alert>);
    for (const text of ['操作提示', '发送后会在当前终端新建续接会话，旧命令不会自动重试。']) {
      expect(screen.getByText(text).className).not.toContain('translate-y');
    }
    expect(screen.getByRole('alert')).toHaveAttribute('data-size', size);
  });

  it('uses natural wrapping without balanced or pretty line breaks', () => {
    render(
      <Alert variant="info" size="sm">
        <InfoIcon />
        <AlertDescription>
          当前连接已使用 root 登录，默认具备最高权限。如需最小权限管控，建议改用普通账号并配合受限提权。
        </AlertDescription>
      </Alert>,
    );
    const description = screen.getByText(
      '当前连接已使用 root 登录，默认具备最高权限。如需最小权限管控，建议改用普通账号并配合受限提权。',
    );
    expect(description).not.toHaveClass('text-balance');
    expect(description).not.toHaveClass('md:text-pretty');
    expect(description).not.toHaveClass('text-pretty');
  });
});
