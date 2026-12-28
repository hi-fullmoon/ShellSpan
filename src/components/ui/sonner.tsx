import { useEffect, useRef } from "react"
import { useTheme } from "@/hooks/useTheme"
import { Toaster as Sonner, type ToasterProps, toast } from "sonner"
import { CircleCheckIcon, InfoIcon, CircleAlertIcon, CircleXIcon } from "lucide-react"
import { Spinner } from "@/components/ui/spinner"
import { useToastStore } from "@/stores/toastStore"

const Toaster = ({ ...props }: ToasterProps) => {
  const { resolvedTheme = "light" } = useTheme()
  const toasts = useToastStore((s) => s.toasts)
  const removeToast = useToastStore((s) => s.removeToast)
  const shownRef = useRef<Set<string>>(new Set())

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return
    const clickedToast = event.target.closest('[data-sonner-toast]')
    const id = clickedToast?.getAttribute('data-testid')
    if (!id) return
    shownRef.current.delete(id)
    toast.dismiss(id)
    removeToast(id)
  }

  useEffect(() => {
    for (const t of toasts) {
      if (shownRef.current.has(t.id)) continue
      shownRef.current.add(t.id)
      const dismissToast = () => {
        shownRef.current.delete(t.id)
        removeToast(t.id)
      }
      const options = {
        id: t.id,
        testId: t.id,
        description: t.description,
        duration: t.duration,
        onDismiss: dismissToast,
        onAutoClose: dismissToast,
        action: t.action ? {
          label: t.action.label,
          onClick: () => {
            t.action?.onClick()
            dismissToast()
          },
        } : undefined,
      }

      switch (t.variant) {
        case "success":
          toast.success(t.message, options)
          break
        case "error":
          toast.error(t.message, options)
          break
        case "info":
        default:
          toast.info(t.message, options)
          break
      }
    }
  }, [toasts])

  return (
    <div onDoubleClick={handleDoubleClick}>
      <Sonner
        theme={resolvedTheme as ToasterProps["theme"]}
        className="toaster group"
        position="top-center"
        duration={3000}
        gap={8}
        visibleToasts={3}
        offset={{ top: 52 }}
        mobileOffset={{ top: 52, right: 12, left: 12 }}
        icons={{
          success: (
            <CircleCheckIcon className="toast-icon-filled size-4 text-app-success" />
          ),
          info: (
            <InfoIcon className="toast-icon-filled size-4 text-ring" />
          ),
          warning: (
            <CircleAlertIcon className="toast-icon-filled size-4 text-app-warning" />
          ),
          error: (
            <CircleXIcon className="toast-icon-filled size-4 text-destructive" />
          ),
          loading: (
            <Spinner className="size-4 text-ring" />
          ),
        }}
        style={
          {
            "--normal-bg": "var(--popover)",
            "--normal-text": "var(--popover-foreground)",
            "--normal-border": "transparent",
            "--border-radius": "var(--radius-sm)",
          } as React.CSSProperties
        }
        toastOptions={{
          classNames: {
            toast:
              'w-fit! min-w-48! max-w-[var(--width)]! gap-1! px-4! py-1.5! text-sm! shadow-[var(--shadow-toast)]!',
            content: 'min-w-0! flex-1!',
            icon: 'mx-0! mt-[3px]! self-start!',
            title: 'font-normal! wrap-anywhere!',
            description: 'mt-0.5! text-xs! text-muted-foreground! wrap-anywhere!',
            actionButton:
              'ml-2! rounded-sm! bg-foreground/[0.06]! text-foreground! hover:bg-foreground/[0.11]! active:bg-foreground/[0.14]! transition-colors! focus-visible:shadow-none! focus-visible:ring-2! focus-visible:ring-ring/50!',
          },
        }}
        {...props}
      />
    </div>
  )
}

export { Toaster }
