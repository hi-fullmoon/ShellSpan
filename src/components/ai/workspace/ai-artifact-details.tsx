import { useEffect, useMemo, useState } from 'react';
import { FileOutputIcon } from 'lucide-react';

import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { useI18n } from '@/hooks/useI18n';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import type { LocaleKey } from '@/locales';
import type { AgentArtifactResponse } from '@/types/agent-session';
import { AiRouteHeader } from './ai-route-header';
import { taskBudgetArtifactTitleKey } from '@/lib/ai/task-token-budget';
import { cn } from '@/lib/utils';
import { AI_CONTENT_CODE_CLASS } from './ai-style-classes';
import { AiToolCopyButton } from './ai-tool-presentation';

const ARTIFACT_PREVIEW_BYTES = 256 * 1024;

const ARTIFACT_KIND_KEYS: Readonly<Record<string, LocaleKey>> = {
  'terminal-output': 'ai.workspace.details.artifactKind.terminalOutput',
  'native-tool-result': 'ai.workspace.details.artifactKind.toolResult',
  'tool-result': 'ai.workspace.details.artifactKind.toolResult',
  'model-tool-result': 'ai.workspace.details.artifactKind.toolResult',
  'structured-compaction': 'ai.workspace.details.artifactKind.compaction',
  'compaction-attempt': 'ai.workspace.details.artifactKind.compaction',
  'context-budget': 'ai.workspace.details.artifactKind.contextBudget',
  'context-budget-checkpoint': 'ai.workspace.details.artifactKind.contextBudget',
  text: 'ai.workspace.details.artifactKind.text',
  'fleet-reconciliation': 'ai.workspace.details.artifactKind.reconciliation',
  'recovery-reconciliation': 'ai.workspace.details.artifactKind.reconciliation',
  'independent-fleet-verification': 'ai.workspace.details.artifactKind.verification',
  'independent-fleet-review': 'ai.workspace.details.artifactKind.review',
  'artifact-integrity': 'ai.workspace.details.artifactKind.integrity',
};

const ARTIFACT_SENSITIVITY_KEYS: Readonly<Record<AgentArtifactResponse['metadata']['sensitivity'], LocaleKey>> = {
  internal: 'ai.workspace.details.sensitivity.internal',
  sensitiveRedacted: 'ai.workspace.details.sensitivity.sensitiveRedacted',
};

function artifactKindLabel(
  kind: string,
  t: (key: LocaleKey) => string,
): string {
  const key = taskBudgetArtifactTitleKey(kind) ?? ARTIFACT_KIND_KEYS[kind];
  return key ? t(key) : kind;
}

function artifactSensitivityLabel(
  sensitivity: AgentArtifactResponse['metadata']['sensitivity'],
  t: (key: LocaleKey) => string,
): string {
  const key = ARTIFACT_SENSITIVITY_KEYS[sensitivity];
  return key ? t(key) : sensitivity;
}

function decodeBody(bodyBase64: string): string {
  const binary = atob(bodyBase64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function displayBody(artifact: AgentArtifactResponse): string {
  const decoded = decodeBody(artifact.bodyBase64);
  if (!artifact.metadata.mediaType.toLowerCase().includes('json')) return decoded;
  try {
    return JSON.stringify(JSON.parse(decoded), null, 2);
  } catch {
    return decoded;
  }
}

function ArtifactBody({ artifact }: { readonly artifact: AgentArtifactResponse }) {
  const { t } = useI18n();
  const text = useMemo(() => displayBody(artifact), [artifact]);
  const image = artifact.metadata.mediaType.toLowerCase().startsWith('image/');
  if (image) {
    return (
      <div className="ai-artifact-image-surface grid max-w-full place-items-center overflow-hidden p-3">
        <img
          className="block max-h-65 max-w-full object-contain"
          src={`data:${artifact.metadata.mediaType};base64,${artifact.bodyBase64}`}
          alt={artifact.metadata.title}
        />
      </div>
    );
  }
  return (
    <div className="ai-detail-code-wrap relative min-w-0 max-w-full overflow-hidden">
      <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code max-h-65 overflow-auto whitespace-pre-wrap break-words')} tabIndex={0}>{text || t('ai.workspace.details.emptyArtifact')}</pre>
      {text && <AiToolCopyButton text={text} className="ai-detail-copy top-1 right-3.5" />}
    </div>
  );
}

export function AiArtifactDetails({
  sessionId,
  node,
  artifactId = node?.artifactId,
  title,
  load,
  onBack,
  onClose,
}: {
  readonly sessionId: string;
  readonly node: AiConversationNodeOf<'artifact'> | null;
  readonly artifactId?: string;
  readonly title?: string;
  readonly load: (sessionId: string, artifactId: string, maxBytes: number) => Promise<AgentArtifactResponse>;
  readonly onBack: () => void;
  readonly onClose?: () => void;
}): React.ReactNode {
  const { t } = useI18n();
  const [state, setState] = useState<
    | { readonly kind: 'loading' }
    | { readonly kind: 'loaded'; readonly artifact: AgentArtifactResponse }
    | { readonly kind: 'error'; readonly message: string }
  >({ kind: 'loading' });
  const artifactSha256 = node?.sha256;
  const titleKey = node ? taskBudgetArtifactTitleKey(node.artifactKind) : null;

  // Streaming rebuilds conversation nodes; reload only when the artifact or its
  // content revision changes so an already visible preview stays mounted.
  useEffect(() => {
    let active = true;
    if (artifactId === undefined) {
      setState({ kind: 'error', message: t('ai.workspace.details.notInWindow') });
      return () => { active = false; };
    }
    setState({ kind: 'loading' });
    void load(sessionId, artifactId, ARTIFACT_PREVIEW_BYTES).then(
      (artifact) => { if (active) setState({ kind: 'loaded', artifact }); },
      (error: unknown) => {
        if (active) setState({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => { active = false; };
  }, [load, artifactId, artifactSha256, sessionId, t]);

  return (
    <div className="ai-details-root @container/ai-workspace flex size-full min-h-0 min-w-0 flex-col" data-slot="ai-artifact-details">
      <AiRouteHeader
        title={title ?? (titleKey ? t(titleKey) : node?.title ?? t('ai.workspace.details.artifactTitle'))}
        description={t('ai.workspace.details.artifactDescription')}
        onBack={onBack}
        onClose={onClose}
      />
      <ScrollArea className="min-h-0 min-w-0 flex-1" aria-label={t('ai.workspace.details.artifactTitle')}>
        {/* Override Base UI's inline fit-content minimum so long payloads stay inside the viewport. */}
        <ScrollAreaContent className="ai-details-body flex min-w-0 flex-col p-3" style={{ minWidth: 0 }}>
          {state.kind === 'loading' && (
            <div className="ai-artifact-loading flex flex-col gap-2" role="status" aria-label={t('common.loading')}>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-32 w-full" />
            </div>
          )}
          {state.kind === 'error' && <p className="ai-detail-error m-0 py-2 [overflow-wrap:anywhere]" role="alert">{state.message}</p>}
          {state.kind === 'loaded' && (
            <>
              <div className="ai-artifact-summary mb-4 flex min-w-0 items-center gap-1">
                <FileOutputIcon aria-hidden="true" />
                <span className="min-w-0 truncate">{artifactKindLabel(state.artifact.metadata.kind, t)}</span>
                <small className="shrink-0">{state.artifact.metadata.mediaType}</small>
                <small className="shrink-0">{state.artifact.metadata.sizeBytes} B</small>
                {state.artifact.truncated && <small className="shrink-0">{t('ai.workspace.details.truncated')}</small>}
              </div>
              <ArtifactBody artifact={state.artifact} />
              <dl className="ai-artifact-metadata mt-4 grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt>SHA-256</dt>
                <dd className="m-0 min-w-0 [overflow-wrap:anywhere]">{state.artifact.metadata.sha256}</dd>
                <dt>{t('ai.workspace.details.sensitivity')}</dt>
                <dd className="m-0 min-w-0 [overflow-wrap:anywhere]">{artifactSensitivityLabel(state.artifact.metadata.sensitivity, t)}</dd>
              </dl>
            </>
          )}
        </ScrollAreaContent>
      </ScrollArea>
    </div>
  );
}
