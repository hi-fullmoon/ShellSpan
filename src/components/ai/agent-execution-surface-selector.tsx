import { ChevronDownIcon, MonitorCogIcon, SquareTerminalIcon } from 'lucide-react';
import { useState } from 'react';

import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AiControlTooltip } from './ai-control-tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useI18n } from '@/hooks/useI18n';
import type { LocaleKey } from '@/locales';
import {
  resolveTerminalSurfacePresentation,
  terminalIntegrationUnavailableKind,
  type RealTerminalPresentationState,
  type RemoteGlibcMismatch,
  type TerminalIntegrationUnavailableKind,
  type TerminalSurfaceRuntimeFallbackSignal,
  type WindowsPowerShell7Unavailable,
} from '@/lib/terminal/terminal-surface-semantics';
import type { AgentExecutionSurface } from '@/types/agent-session';

const SEMANTIC_EXECUTION_SURFACE_OPTIONS = [
  {
    surface: 'direct',
    icon: MonitorCogIcon,
    label: 'agent.executionSurface.v1.direct',
    description: 'agent.executionSurface.v1.directDescription',
  },
  {
    surface: 'boundTerminal',
    icon: SquareTerminalIcon,
    label: 'agent.executionSurface.v1.visibleCommand',
    description: 'agent.executionSurface.v1.readyDescription',
  },
] as const;

const REAL_TERMINAL_STATE_COPY: Record<
  RealTerminalPresentationState,
  { readonly label: LocaleKey; readonly description: LocaleKey }
> = {
  initializing: {
    label: 'agent.executionSurface.v1.state.initializing',
    description: 'agent.executionSurface.v1.initializingDescription',
  },
  ready: {
    label: 'agent.executionSurface.v1.state.ready',
    description: 'agent.executionSurface.v1.readyDescription',
  },
  busy: {
    label: 'agent.executionSurface.v1.state.busy',
    description: 'agent.executionSurface.v1.busyDescription',
  },
  unavailable: {
    label: 'agent.executionSurface.v1.state.unavailable',
    description: 'agent.executionSurface.v1.unavailableDescription',
  },
};

const DIRECT_FALLBACK_COPY = {
  label: 'agent.executionSurface.v1.state.directFallback',
  description: 'agent.executionSurface.v1.directFallbackDescription',
} as const;

const UNAVAILABLE_REASON_DESCRIPTION: Record<TerminalIntegrationUnavailableKind, LocaleKey> = {
  uploadFailed: 'agent.executionSurface.v1.nativeUploadFailedDescription',
  startupTimedOut: 'agent.executionSurface.v1.nativeSshStartupTimedOut',
  controlClosed: 'agent.executionSurface.v1.controlChannelClosedDescription',
  unsupportedShell: 'agent.executionSurface.v1.unsupportedShellDescription',
  resourcesUnavailable: 'agent.executionSurface.v1.nativeResourcesUnavailableDescription',
  capabilityUnavailable: 'agent.executionSurface.v1.nativeCapabilityUnavailableDescription',
};

export interface AgentExecutionSurfaceSelectorProps {
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly surface: AgentExecutionSurface;
  readonly realTerminalState?: RealTerminalPresentationState;
  readonly nativeStartupTimedOut?: boolean;
  readonly integrationReason?: string;
  readonly glibcMismatch?: RemoteGlibcMismatch | null;
  readonly windowsPowerShell7Fallback?: WindowsPowerShell7Unavailable | null;
  readonly sandboxDirectOnly?: 'local' | 'remote';
  readonly sandboxVisiblePty?: boolean;
  /** Reserved for a future authoritative runtime routing result. */
  readonly runtimeFallback?: TerminalSurfaceRuntimeFallbackSignal;
  readonly onSurfaceChange?: (surface: AgentExecutionSurface) => void;
}

/** Session-scoped execution choice; changes apply only after the Agent becomes idle. */
export function AgentExecutionSurfaceSelector({
  disabled = false,
  disabledReason,
  surface,
  realTerminalState = 'unavailable',
  nativeStartupTimedOut = false,
  integrationReason,
  glibcMismatch,
  windowsPowerShell7Fallback,
  sandboxDirectOnly,
  sandboxVisiblePty = false,
  runtimeFallback,
  onSurfaceChange,
}: AgentExecutionSurfaceSelectorProps): React.ReactNode {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const presentation = resolveTerminalSurfacePresentation(
    surface,
    realTerminalState,
    runtimeFallback,
  );
  const options = SEMANTIC_EXECUTION_SURFACE_OPTIONS;
  const current = options.find((option) => option.surface === surface) ?? options[0];
  const CurrentIcon = current.icon;
  const disabledHint = disabled ? (disabledReason ?? t('agent.executionSurface.switchHint')) : undefined;
  const realTerminalCopy = REAL_TERMINAL_STATE_COPY[presentation.realTerminalState];
  const visibleAvailable = !sandboxDirectOnly
    && (sandboxVisiblePty || presentation.realTerminalState === 'ready');
  const unavailableKind = nativeStartupTimedOut
    ? 'startupTimedOut'
    : terminalIntegrationUnavailableKind(integrationReason);
  const realTerminalDescription = sandboxDirectOnly
    ? t(sandboxDirectOnly === 'local' ? 'ai.error.localSandboxDirectRequired' : 'ai.error.sandboxDirectRequired')
    : sandboxVisiblePty
      ? t('agent.executionSurface.v1.sandboxReadyDescription')
      : presentation.realTerminalState !== 'unavailable'
    ? t(realTerminalCopy.description)
    : glibcMismatch
      ? t('agent.executionSurface.v1.remoteGlibcTooOld', { ...glibcMismatch })
      : windowsPowerShell7Fallback
        ? windowsPowerShell7Fallback.kind === 'missing'
          ? t('agent.executionSurface.v1.windowsPowerShell7Missing', { minimum: windowsPowerShell7Fallback.minimum })
          : windowsPowerShell7Fallback.kind === 'tooOld'
            ? t('agent.executionSurface.v1.windowsPowerShell7TooOld', {
              actual: windowsPowerShell7Fallback.actual,
              minimum: windowsPowerShell7Fallback.minimum,
            })
            : t('agent.executionSurface.v1.windowsPowerShell7Untrusted')
        : t(unavailableKind ? UNAVAILABLE_REASON_DESCRIPTION[unavailableKind] : realTerminalCopy.description);
  const currentStateDescription = presentation.state === 'directFallback'
    ? t(DIRECT_FALLBACK_COPY.description)
    : surface === 'boundTerminal'
      ? realTerminalDescription
      : t(current.description);
  const accessibleDescription = [currentStateDescription, disabledHint]
    .filter((value): value is string => Boolean(value))
    .join(' ') || undefined;

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <AiControlTooltip menuOpen={open} controlDisabled={disabled}
        className="max-w-[154px] shrink-0"
        label={`${t('agent.executionSurface')}: ${t(current.label)} · ${accessibleDescription}`}>
      <DropdownMenuTrigger
        render={(
          <Button
            variant="ghost"
            size="xs"
            className="ai-execution-surface-trigger h-7 min-w-0 max-w-[154px] shrink-0 px-[7px]"
            data-execution-surface={surface}
            data-terminal-surface-state={presentation.state}
            data-real-terminal-state={presentation.realTerminalState}
            disabled={disabled}
            aria-label={`${t('agent.executionSurface')}: ${t(current.label)}`}
            aria-description={accessibleDescription}
          />
        )}
      >
        <span
          data-slot="agent-execution-surface-trigger-content"
          className="ai-composer-control-content inline-flex min-w-0 items-center gap-1 leading-none"
        >
          <CurrentIcon data-icon="inline-start" strokeWidth={1.75} />
          <span className="ai-execution-surface-label max-w-24 truncate">{t(current.label)}</span>
          <ChevronDownIcon data-icon="inline-end" />
        </span>
      </DropdownMenuTrigger>
      </AiControlTooltip>
      <DropdownMenuContent
        side="top"
        sideOffset={8}
        align="start"
        className="ai-execution-surface-menu w-[284px] max-w-[calc(100vw-16px)] p-[3px]"
        aria-label={t('agent.executionSurface')}
      >
        <DropdownMenuGroup>
          <DropdownMenuRadioGroup
            value={surface}
            onValueChange={(value) => {
              if (value === 'direct') onSurfaceChange?.(value);
              if (value === 'boundTerminal' && visibleAvailable) {
                onSurfaceChange?.(value);
              }
            }}
          >
            {options.map((option) => {
              const Icon = option.icon;
              const directFallback = option.surface === 'direct'
                && presentation.state === 'directFallback';
              const terminalState = option.surface === 'boundTerminal' && !sandboxDirectOnly
                ? realTerminalCopy
                : undefined;
              const statusCopy = directFallback ? DIRECT_FALLBACK_COPY : terminalState;
              const description = option.surface === 'boundTerminal'
                ? realTerminalDescription
                : t(directFallback ? DIRECT_FALLBACK_COPY.description : option.description);
              return (
                <DropdownMenuRadioItem
                  key={option.surface}
                  value={option.surface}
                  closeOnClick
                  disabled={option.surface === 'boundTerminal' && !visibleAvailable}
                  className="ai-execution-surface-menu-option min-h-12 items-start gap-1 py-2 pr-8 pl-2"
                  aria-description={description}
                >
                  <Icon className="mt-0.5" strokeWidth={1.6} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="min-w-0 truncate">{t(option.label)}</span>
                      {statusCopy && (
                        <Badge
                          variant="secondary"
                          size="sm"
                          aria-hidden="true"
                          className={directFallback ? BADGE_TONES.amber : BADGE_TONES.neutral}
                        >
                          {t(statusCopy.label)}
                        </Badge>
                      )}
                    </span>
                    <span className="text-[11px] leading-4 text-muted-foreground" aria-hidden="true">
                      {description}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
