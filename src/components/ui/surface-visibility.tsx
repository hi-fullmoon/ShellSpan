import * as React from "react"

interface DismissiblePopupActions {
  close: () => void
  unmount: () => void
}

const SurfaceVisibilityContext = React.createContext(true)

function SurfaceVisibilityProvider({
  visible,
  children,
}: {
  visible: boolean
  children: React.ReactNode
}) {
  const parentVisible = React.useContext(SurfaceVisibilityContext)
  const effectiveVisible = parentVisible && visible

  return (
    <SurfaceVisibilityContext.Provider value={effectiveVisible}>
      {children}
    </SurfaceVisibilityContext.Provider>
  )
}

function useSurfaceVisible(): boolean {
  return React.useContext(SurfaceVisibilityContext)
}

function isCanceledEventDetails(eventDetails: unknown): boolean {
  return (
    typeof eventDetails === "object"
    && eventDetails !== null
    && "isCanceled" in eventDetails
    && Boolean((eventDetails as { isCanceled?: boolean }).isCanceled)
  )
}

function useDismissOnSurfaceHide<
  TActions extends DismissiblePopupActions,
  TDetails = unknown,
>({
  open,
  defaultOpen,
  onOpenChange,
  onOpenChangeComplete,
  actionsRef,
}: {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean, eventDetails: TDetails) => void
  onOpenChangeComplete?: (open: boolean) => void
  actionsRef?: React.RefObject<TActions | null>
}) {
  const visible = useSurfaceVisible()
  const internalActionsRef = React.useRef<TActions | null>(null)
  const isOpenRef = React.useRef(Boolean(open ?? defaultOpen))
  const isMountedRef = React.useRef(Boolean(open ?? defaultOpen))

  if (open !== undefined) {
    isOpenRef.current = open
    if (open) isMountedRef.current = true
  }

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean, eventDetails: TDetails) => {
      onOpenChange?.(nextOpen, eventDetails)
      if (!isCanceledEventDetails(eventDetails)) {
        if (open === undefined) {
          isOpenRef.current = nextOpen
        }
        if (nextOpen) {
          isMountedRef.current = true
        }
      }
    },
    [onOpenChange, open],
  )

  const handleOpenChangeComplete = React.useCallback(
    (nextOpen: boolean) => {
      isMountedRef.current = nextOpen
      onOpenChangeComplete?.(nextOpen)
    },
    [onOpenChangeComplete],
  )

  const mergedActionsRef = React.useMemo<React.RefObject<TActions | null>>(
    () => ({
      get current() {
        return internalActionsRef.current
      },
      set current(value: TActions | null) {
        internalActionsRef.current = value
        if (actionsRef) {
          actionsRef.current = value
        }
      },
    }),
    [actionsRef],
  )

  const prevVisibleRef = React.useRef(visible)
  const needsUnmountRef = React.useRef(false)
  React.useLayoutEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (visible) {
      needsUnmountRef.current = false
      return
    }
    if (wasVisible) {
      const wasOpen = isOpenRef.current
      const wasMounted = isMountedRef.current
      if (wasOpen || wasMounted) {
        needsUnmountRef.current = true
      }
      if (wasOpen) {
        internalActionsRef.current?.close()
      }
    }
    if (needsUnmountRef.current) {
      internalActionsRef.current?.unmount()
      if (!isOpenRef.current) {
        needsUnmountRef.current = false
        isMountedRef.current = false
      }
    }
  }, [visible, open])

  return {
    actionsRef: mergedActionsRef,
    onOpenChange: handleOpenChange,
    onOpenChangeComplete: handleOpenChangeComplete,
  }
}

export {
  SurfaceVisibilityProvider,
  useDismissOnSurfaceHide,
  useSurfaceVisible,
}
