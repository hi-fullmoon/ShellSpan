import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { TooltipProvider } from '@/components/ui/tooltip';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useCodeEditorDocumentStore } from '@/stores/codeEditorDocumentStore';
import { applyTheme } from '@/lib/theme';
import type { Locale, ReadEditableFileResponse, ReadRemoteFileResponse } from '@/types';
import { CodeEditor } from '../code-editor';
import { UnsavedChangesDialog } from '../unsaved-changes-dialog';
import { SftpPreviewDialog } from '@/components/sftp/sftp-preview-dialog';
import '@/styles/base.css';
import '@/styles/sftp.css';

const SAMPLE_JS = `'use strict';

const http = require('node:http');
const path = require('node:path');
const { TodoStore } = require('./store');

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE_LENGTH = 200;
const VALID_STATUS = ['all', 'open', 'done'];

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8; x-very-long-header-value-for-horizontal-scroll-verification-across-wide-desktop-viewports-exceeding-960px-width=true',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: code, message });
}

${Array.from({ length: 30 }, (_, idx) => `const line_${idx + 1} = 'row-${idx + 1}';`).join('\n')}
`;

const root = createRoot(document.getElementById('root')!);

function EditorScene({ findOpenDefault }: { readonly findOpenDefault: boolean }) {
  const [value, setValue] = useState(SAMPLE_JS);
  const [findOpen, setFindOpen] = useState(findOpenDefault);
  const [saveCount, setSaveCount] = useState(0);

  return (
    <TooltipProvider>
      <div
        data-slot="agent-workspace-file-preview-panel"
        data-save-count={saveCount}
        data-doc-length={value.length}
        className="flex h-dvh w-dvw flex-col overflow-hidden bg-card"
      >
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-app-border/40 px-3 text-xs">
          <span className="font-medium">app.js</span>
          <span data-slot="scene-save-count" className="text-muted-foreground">
            {saveCount}
          </span>
        </div>
        <CodeEditor
          documentKey="local:/demo/app.js"
          value={value}
          fileName="app.js"
          findOpen={findOpen}
          onFindOpenChange={setFindOpen}
          onChange={(next) => setValue(next)}
          onSave={() => setSaveCount((count) => count + 1)}
        />
      </div>
    </TooltipProvider>
  );
}

function UnsavedDialogScene() {
  return (
    <TooltipProvider>
      <div className="h-dvh w-dvw bg-background">
        <UnsavedChangesDialog
          open
          fileNames={['app.js']}
          onSaveAndClose={() => undefined}
          onDiscard={() => undefined}
          onCancel={() => undefined}
        />
      </div>
    </TooltipProvider>
  );
}

function SftpEditScene() {
  const [open, setOpen] = useState(true);
  const [savedText, setSavedText] = useState('worker_processes 1;\n');
  const preview: ReadRemoteFileResponse = {
    path: '/etc/nginx/nginx.conf',
    name: 'nginx.conf',
    content: savedText,
    size: savedText.length,
    isText: true,
    contentEncoding: 'utf8',
    truncated: false,
  };
  const editable: ReadEditableFileResponse = {
    ...preview,
    editable: true,
    largeFileMode: false,
    readOnlyReason: null,
    lineEnding: 'lf',
    hasBom: false,
    sha256: 'sha-1',
    modifiedMs: 1_000,
  };

  return (
    <TooltipProvider>
      <div className="h-dvh w-dvw bg-background" data-sftp-open={open ? 'true' : 'false'}>
        <SftpPreviewDialog
          open={open}
          content={preview}
          onClose={() => setOpen(false)}
          editActions={{
            isRemote: true,
            maxEditBytes: 5 * 1024 * 1024,
            readForEdit: async () => editable,
            saveFile: async ({ content }) => {
              setSavedText(content);
              return {
                status: 'saved',
                path: preview.path,
                size: content.length,
                sha256: 'sha-2',
                modifiedMs: 2_000,
              };
            },
          }}
        />
      </div>
    </TooltipProvider>
  );
}

export async function mountScene(
  scene: 'editor' | 'unsaved-dialog' | 'sftp-edit',
  locale: Locale = 'zh-CN',
  theme: 'light' | 'dark' = 'light',
  options?: { readonly findOpen?: boolean },
): Promise<void> {
  useCodeEditorDocumentStore.getState().resetAll();
  applyTheme(theme);
  useAppStore.setState({ locale });
  await initI18n(locale);
  flushSync(() => {
    if (scene === 'editor') {
      root.render(<EditorScene findOpenDefault={Boolean(options?.findOpen)} />);
    } else if (scene === 'unsaved-dialog') {
      root.render(<UnsavedDialogScene />);
    } else {
      root.render(<SftpEditScene />);
    }
  });
}
