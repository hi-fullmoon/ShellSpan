import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { BookmarkIcon, BookmarkPlusIcon, EllipsisIcon, XIcon } from 'lucide-react';
import { Button } from '../button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../dropdown-menu';
import { TooltipProvider } from '../tooltip';
import { applyTheme } from '@/lib/theme';
import '@/styles/base.css';

const root = createRoot(document.getElementById('root')!);

export const LONG_BOOKMARK_A = '/root/nginx-backup-2026-12-08-archive';
export const LONG_BOOKMARK_B = '/home/DZFP_571_3522228-b138-45d6baae884f';
export const SHORT_BOOKMARK = '/var/log';

function MenuFixture() {
  const [selected, setSelected] = useState<string>('');
  const bookmarks = [LONG_BOOKMARK_A, LONG_BOOKMARK_B, SHORT_BOOKMARK];

  return (
    <main className="flex h-screen w-screen items-start justify-end p-6">
      <div data-testid="selected-bookmark" className="mr-auto text-xs">{selected}</div>
      <TooltipProvider delay={150}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon" aria-label="More">
                <EllipsisIcon aria-hidden="true" />
              </Button>
            }
          />
          <DropdownMenuContent align="end" className="w-auto min-w-32">
            <DropdownMenuSub defaultOpen>
              <DropdownMenuSubTrigger className="px-2.5 py-1.5 text-xs leading-4 [&_svg:not([class*='size-'])]:size-3.5">
                <BookmarkIcon aria-hidden="true" />
                书签
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                side="left"
                sideOffset={4}
                className="max-h-[min(320px,calc(100vh-1rem))] w-auto min-w-36 max-w-52 overflow-x-hidden overflow-y-auto"
              >
                <DropdownMenuItem size="sm" className="[&_svg:not([class*='size-'])]:size-3.5">
                  <BookmarkPlusIcon aria-hidden="true" />
                  添加书签
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {bookmarks.map((bookmarkPath) => (
                  <div key={bookmarkPath} className="group/bookmark relative flex items-center">
                    <DropdownMenuItem
                      size="sm"
                      onClick={() => setSelected(bookmarkPath)}
                      className="pr-7 [&_svg:not([class*='size-'])]:size-3.5"
                    >
                      <BookmarkIcon aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono">{bookmarkPath}</span>
                    </DropdownMenuItem>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`移除书签 ${bookmarkPath}`}
                      className="absolute right-1 flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover/bookmark:opacity-100 group-focus-within/bookmark:opacity-100"
                    >
                      <XIcon aria-hidden="true" className="size-3" />
                    </button>
                  </div>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
    </main>
  );
}

export async function mount() {
  applyTheme('light');
  flushSync(() => root.render(<MenuFixture />));
  await document.fonts.ready;
  return {
    longA: LONG_BOOKMARK_A,
    longB: LONG_BOOKMARK_B,
    short: SHORT_BOOKMARK,
  };
}
