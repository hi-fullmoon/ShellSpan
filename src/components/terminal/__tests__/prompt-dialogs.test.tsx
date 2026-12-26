import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CredentialPromptDialog } from '../credential-prompt-dialog';
import { KeychainKeyPromptDialog } from '../keychain-key-prompt-dialog';
import { useKeychainKeyPromptStore } from '@/stores/keychainKeyPromptStore';
import { useKeychainStore } from '@/stores/keychainStore';
import { usePasswordPromptStore } from '@/stores/passwordPromptStore';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe('CredentialPromptDialog & KeychainKeyPromptDialog', () => {
  beforeEach(() => {
    usePasswordPromptStore.setState({ pending: null });
    useKeychainKeyPromptStore.setState({ pending: null });
    useKeychainStore.setState({ keys: [], initialized: true });
  });

  it('keeps CredentialPromptDialog open on backdrop click and cancels on Escape', async () => {
    render(<CredentialPromptDialog />);

    let resultPromise!: Promise<{ password: string } | null>;
    act(() => {
      resultPromise = usePasswordPromptStore.getState().requestPassword({
        profileId: 'p-1',
        host: '10.0.0.1',
        username: 'root',
      });
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(usePasswordPromptStore.getState().pending).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await resultPromise).toBeNull();
    expect(usePasswordPromptStore.getState().pending).toBeNull();
  });

  it('keeps KeychainKeyPromptDialog open on backdrop click and cancels on Escape', async () => {
    render(<KeychainKeyPromptDialog />);

    let resultPromise!: Promise<{ kind: 'key'; keyId: string } | null>;
    act(() => {
      resultPromise = useKeychainKeyPromptStore.getState().requestKey({
        profileId: 'p-2',
        host: '10.0.0.2',
        username: 'ops',
      });
    });

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const keySelect = screen.getByRole('combobox', { name: 'common.keychainKey' });
    expect(keySelect).toBeDisabled();
    expect(keySelect).toHaveClass('rounded-md', 'bg-muted/50');
    expect(keySelect).not.toHaveClass('border-dashed');
    expect(keySelect).toHaveTextContent('connection.form.noKeychainKeys');
    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(useKeychainKeyPromptStore.getState().pending).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await resultPromise).toBeNull();
    expect(useKeychainKeyPromptStore.getState().pending).toBeNull();
  });
});
