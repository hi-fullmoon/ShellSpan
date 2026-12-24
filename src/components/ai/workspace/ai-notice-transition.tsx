import { useEffect, useState } from 'react';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';

export interface AiNoticeTransitionProps {
  readonly children: React.ReactElement | null;
  /** Play the entrance transition when a notice is already present on mount. */
  readonly animateOnMount?: boolean;
  /** Keep initial-mount immediacy until a newly switched context settles. */
  readonly settling?: boolean;
}

/** Animate notices in and preserve departing content until its exit completes. */
export function AiNoticeTransition({
  children,
  animateOnMount = true,
  settling = false,
}: AiNoticeTransitionProps): React.ReactNode {
  const [lastContent, setLastContent] = useState(children);
  // Mount closed when animating on mount so Base UI measures and animates even
  // an initially present notice. When switching tabs or sessions, allow the
  // initial settled notice to mount already open without replaying an entrance.
  const [allowImmediateMount, setAllowImmediateMount] = useState(!animateOnMount);
  const [ready, setReady] = useState(!animateOnMount && children !== null);
  const present = children !== null;
  const openImmediately = allowImmediateMount && present && !ready;

  useEffect(() => {
    setReady(present);
    if (!settling || present) setAllowImmediateMount(false);
  }, [present, settling]);

  if (children && children !== lastContent) setLastContent(children);
  if (!children && !lastContent) return null;

  return (
    <Collapsible open={(ready || openImmediately) && present} className="contents">
      <CollapsibleContent
        data-slot="ai-notice-transition"
        className="ai-notice-transition"
        inert={!children || undefined}
        aria-hidden={!children || undefined}
      >
        {children ?? lastContent}
      </CollapsibleContent>
    </Collapsible>
  );
}
