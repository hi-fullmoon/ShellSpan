import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { PathBreadcrumb } from '../path-breadcrumb';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en-US',
  }),
}));

let resizeCallback: ResizeObserverCallback | null = null;
let originalResizeObserver: typeof window.ResizeObserver | undefined;

class ResizeObserverMock {
  constructor(callback: ResizeObserverCallback) {
    resizeCallback = callback;
  }

  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

beforeAll(() => {
  originalResizeObserver = window.ResizeObserver;
  Object.defineProperty(window, 'ResizeObserver', {
    writable: true,
    value: ResizeObserverMock,
  });
});

afterAll(() => {
  Object.defineProperty(window, 'ResizeObserver', {
    writable: true,
    value: originalResizeObserver,
  });
});

afterEach(() => {
  resizeCallback = null;
});

describe('PathBreadcrumb', () => {
  it('uses a taller container and matching controls', () => {
    const { container } = render(
      <PathBreadcrumb path="/home/user" onNavigate={vi.fn()} />,
    );

    expect(container.firstChild).toHaveClass('h-8');
    screen.getAllByRole('button').forEach((button) => {
      expect(button).toHaveClass('h-6');
    });
  });

  it('renders / for root path', () => {
    render(<PathBreadcrumb path="/" onNavigate={vi.fn()} />);
    expect(screen.getByRole('button', { name: '/' })).toBeInTheDocument();
  });

  it('renders root segment as / for nested paths', () => {
    const onNavigate = vi.fn();
    render(<PathBreadcrumb path="/home/user" onNavigate={onNavigate} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('/');
    fireEvent.click(buttons[0]);
    expect(onNavigate).toHaveBeenCalledWith('/');
  });

  it('normalizes a Windows path entered for local navigation', () => {
    const onNavigate = vi.fn();
    const { container } = render(
      <PathBreadcrumb
        path="C:/Users/tester"
        pathKind="local"
        onNavigate={onNavigate}
      />,
    );

    fireEvent.doubleClick(container.firstChild as HTMLElement);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'D:\\Games\\Warcraft3_1.24E' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNavigate).toHaveBeenCalledWith('D:/Games/Warcraft3_1.24E');
  });

  it('preserves backslashes entered for remote navigation', () => {
    const onNavigate = vi.fn();
    const { container } = render(
      <PathBreadcrumb path="/home/tester" onNavigate={onNavigate} />,
    );

    fireEvent.doubleClick(container.firstChild as HTMLElement);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '/home/name\\with\\slashes' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNavigate).toHaveBeenCalledWith('/home/name\\with\\slashes');
  });

  it('preserves backslashes when rendering and navigating remote segments', () => {
    const onNavigate = vi.fn();
    render(
      <PathBreadcrumb
        path={'/home/name\\with\\slashes/child'}
        onNavigate={onNavigate}
      />,
    );

    const segment = screen.getByRole('button', { name: 'name\\with\\slashes' });
    expect(screen.queryByRole('button', { name: 'with' })).not.toBeInTheDocument();
    fireEvent.click(segment);

    expect(onNavigate).toHaveBeenCalledWith('/home/name\\with\\slashes');
  });

  it('keeps double-click editing on the breadcrumb background', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    render(<PathBreadcrumb path="/home/user" onNavigate={onNavigate} />);

    await user.dblClick(screen.getByRole('button', { name: 'home' }));

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/home');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('matches the input line height to the displayed breadcrumb text', () => {
    const { container } = render(
      <PathBreadcrumb path="/home/tester" onNavigate={vi.fn()} />,
    );

    fireEvent.doubleClick(container.firstChild as HTMLElement);

    expect(screen.getByRole('textbox')).toHaveClass('leading-none');
  });

  it('removes the focus outline from the inline path input while editing', () => {
    const { container } = render(
      <PathBreadcrumb path="/home/tester" onNavigate={vi.fn()} />,
    );

    fireEvent.doubleClick(container.firstChild as HTMLElement);

    expect(screen.getByRole('textbox')).toHaveClass('outline-none!', 'focus-visible:outline-none!');
  });

  it('limits each segment width to 200px', () => {
    render(<PathBreadcrumb path="/very/long/segment/name" onNavigate={vi.fn()} />);
    const spans = screen.getAllByText(/very|long|segment|name/);
    spans.forEach((span) => {
      expect(span).toHaveClass('max-w-[200px]');
    });
  });

  it('collapses to root, ellipsis, and last segment in a narrow container', () => {
    const path = '/a/b/c/d/e/f/g/h/i/j';
    const { container } = render(<PathBreadcrumb path={path} onNavigate={vi.fn()} />);
    const div = container.firstChild as HTMLDivElement;

    Object.defineProperty(div, 'scrollWidth', { value: 1000, configurable: true });
    Object.defineProperty(div, 'clientWidth', { value: 100, configurable: true });

    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 100 } } as unknown as ResizeObserverEntry],
        new ResizeObserverMock(resizeCallback),
      );
    });

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveTextContent('/');
    expect(buttons[1]).toHaveAccessibleName('sftp.breadcrumb.showHiddenSegments');
    expect(buttons[1]).toHaveTextContent('...');
    expect(buttons[2]).toHaveTextContent('j');
    expect(screen.queryByRole('button', { name: 'a' })).not.toBeInTheDocument();
  });

  it('opens collapsed path segments as a menu and navigates to them', async () => {
    const onNavigate = vi.fn();
    const { container } = render(<PathBreadcrumb path="/a/b/c/d" onNavigate={onNavigate} />);
    const div = container.firstChild as HTMLDivElement;

    Object.defineProperty(div, 'clientWidth', { value: 100, configurable: true });
    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 100 } } as unknown as ResizeObserverEntry],
        new ResizeObserverMock(resizeCallback),
      );
    });

    const ellipsis = screen.getByRole('button', { name: 'sftp.breadcrumb.showHiddenSegments' });
    fireEvent.click(ellipsis);

    const hiddenSegment = await screen.findByRole('menuitem', { name: 'b' });
    expect(hiddenSegment).not.toHaveAttribute('title');
    expect(screen.getByRole('menuitem', { name: 'a' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'c' })).toBeInTheDocument();

    fireEvent.click(hiddenSegment);
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/a/b'));
  });

  it('does not oscillate between collapsed and expanded content', () => {
    const path = '/a/b/c/d/e/f/g/h/i/j';
    const { container } = render(<PathBreadcrumb path={path} onNavigate={vi.fn()} />);
    const div = container.firstChild as HTMLDivElement;

    Object.defineProperty(div, 'scrollWidth', {
      configurable: true,
      get: () => (screen.getAllByRole('button').length > 3 ? 1000 : 100),
    });
    Object.defineProperty(div, 'clientWidth', { value: 160, configurable: true });

    const buttonCounts: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      act(() => {
        resizeCallback?.(
          [{ contentRect: { width: 160 } } as unknown as ResizeObserverEntry],
          new ResizeObserverMock(resizeCallback),
        );
      });
      buttonCounts.push(screen.getAllByRole('button').length);
    }

    expect(new Set(buttonCounts).size).toBe(1);
    expect(buttonCounts[0]).toBe(3);
  });

  it('uses measured button widths before collapsing', () => {
    const path = '/a/b/c/d';
    const { container } = render(<PathBreadcrumb path={path} onNavigate={vi.fn()} />);
    const measurement = container.querySelector<HTMLElement>(
      '[data-breadcrumb-measurement]',
    )!;
    const root = measurement.querySelector<HTMLElement>('[data-breadcrumb-root]')!;
    const ellipsis = measurement.querySelector<HTMLElement>(
      '[data-breadcrumb-ellipsis]',
    )!;
    const chevron = measurement.querySelector<SVGElement>('svg')!;
    const segments = measurement.querySelectorAll<HTMLElement>(
      '[data-breadcrumb-segment]',
    );

    root.getBoundingClientRect = () => ({ width: 24 }) as DOMRect;
    ellipsis.getBoundingClientRect = () => ({ width: 24 }) as DOMRect;
    chevron.getBoundingClientRect = () => ({ width: 12 }) as DOMRect;
    segments.forEach((segment) => {
      segment.getBoundingClientRect = () => ({ width: 32 }) as DOMRect;
    });

    act(() => {
      resizeCallback?.(
        [{ contentRect: { width: 250 } } as unknown as ResizeObserverEntry],
        new ResizeObserverMock(resizeCallback),
      );
    });

    expect(screen.getAllByRole('button')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: '...' })).not.toBeInTheDocument();
  });

  it('requires double-clicking the empty background of the path bar to start editing', () => {
    const { container } = render(<PathBreadcrumb path="/home/tester" onNavigate={vi.fn()} />);
    const breadcrumb = container.firstChild as HTMLElement;

    fireEvent.click(breadcrumb);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    fireEvent.doubleClick(breadcrumb);
    expect(screen.getByRole('textbox')).toHaveValue('/home/tester');
  });

  it('does not reset draft text when double-clicking inside the path input while editing', () => {
    const { container } = render(<PathBreadcrumb path="/home/tester" onNavigate={vi.fn()} />);

    fireEvent.doubleClick(container.firstChild as HTMLElement);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '/home/tester/draft' } });
    fireEvent.doubleClick(input);

    expect(screen.getByRole('textbox')).toHaveValue('/home/tester/draft');
  });

  it('collapses selection to a caret on an immediate follow-up click after double-clicking into edit mode', () => {
    const path = '/home/admin/todo-app-ts/src';
    const { container } = render(<PathBreadcrumb path={path} onNavigate={vi.fn()} />);

    fireEvent.doubleClick(container.firstChild as HTMLElement);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(path.length);

    const trailingClick = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 3 });
    fireEvent(input, trailingClick);
    expect(trailingClick.defaultPrevented).toBe(true);
    expect(input.selectionStart).toBe(path.length);
    expect(input.selectionEnd).toBe(path.length);

    // Later triple-clicks while editing should behave normally.
    const laterTripleClick = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 3 });
    fireEvent(input, laterTripleClick);
    expect(laterTripleClick.defaultPrevented).toBe(false);
  });
});
