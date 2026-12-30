import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { MessageScroller } from '../chat-primitives';
import { AssistantMessageContent } from '../assistant-message-content';
import { initI18n } from '@/locales';
import '@/styles/base.css';
import '../styles/styles.css';

const root = createRoot(document.getElementById('root')!);
let revision = 0;
await initI18n('en-US');

// Render repository documents through production Markdown and scrolling code.
// Layout, scroll events and observers all run natively in the browser.
Object.assign(window, {
  renderScrollDocuments(
    documents: { name: string; text: string }[],
    options?: { scope?: 'agent' | 'workbench' | 'terminal' },
  ) {
    revision += 1;
    const scope = options?.scope;
    flushSync(() => root.render(
      <main
        className="ai-panel-shell ai-workspace-root flex h-dvh w-full min-w-0 flex-col"
        data-ai-scope={scope === 'workbench' || scope === 'terminal' ? scope : undefined}
      >
        <MessageScroller
          key={revision}
          className="min-h-0 flex-1"
          contentClassName="ai-conversation-content mx-auto min-w-0 w-[min(calc(100%-var(--ai-shell-clearance)-var(--ai-transcript-extra-inset)-var(--ai-shell-clearance)-var(--ai-transcript-extra-inset)),var(--ai-chat-content-max-width))] gap-0 px-0 pt-0 pb-7"
          followKey="documents"
          initialAnchor={{ nodeKey: documents[0]?.name ?? '', atBottom: false, offset: 0, scrollTop: 0 }}
        >
          {documents.map(({ name, text }) => (
            <div key={name} data-ai-node-key={name}>
              <AssistantMessageContent blocks={[{ type: 'text', text }]} streaming={false} />
            </div>
          ))}
        </MessageScroller>
      </main>,
    ));
  },
});
