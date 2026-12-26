"use client"

import * as React from "react"
import { useState } from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

import { useI18n } from "@/hooks/useI18n"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { XIcon } from "lucide-react"

const DialogNestingContext = React.createContext({
  parentOpenCount: 0,
  ownOpenCount: 0,
})

function useIsNestedDialog() {
  return React.useContext(DialogNestingContext).parentOpenCount > 0
}

function useDialogNesting<TEventDetails extends { isCanceled?: boolean }>(
  open: boolean | undefined,
  defaultOpen: boolean | undefined,
  onOpenChange: ((open: boolean, eventDetails: TEventDetails) => void) | undefined,
) {
  const { ownOpenCount: parentOpenCount } = React.useContext(DialogNestingContext)
  const [uncontrolledOpen, setUncontrolledOpen] = useState(Boolean(defaultOpen))
  const isOpen = open !== undefined ? open : uncontrolledOpen
  const ownOpenCount = parentOpenCount + (isOpen ? 1 : 0)
  const nestingValue = React.useMemo(
    () => ({ parentOpenCount, ownOpenCount }),
    [parentOpenCount, ownOpenCount],
  )

  const handleOpenChange = (nextOpen: boolean, eventDetails: TEventDetails) => {
    onOpenChange?.(nextOpen, eventDetails)
    if (open === undefined && !eventDetails.isCanceled) {
      setUncontrolledOpen(nextOpen)
    }
  }

  return { nestingValue, handleOpenChange }
}

function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: DialogPrimitive.Root.Props) {
  const { nestingValue, handleOpenChange } = useDialogNesting(
    open,
    defaultOpen,
    onOpenChange,
  )
  return (
    <DialogNestingContext.Provider value={nestingValue}>
      <DialogPrimitive.Root
        data-slot="dialog"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </DialogNestingContext.Provider>
  )
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  variant = "default",
  forceRender = true,
  ...props
}: DialogPrimitive.Backdrop.Props & { variant?: "default" | "image-preview" }) {
  const nested = useIsNestedDialog()
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      data-nested={nested ? "" : undefined}
      forceRender={forceRender}
      className={cn(
        'fixed inset-0 z-50',
        variant === "image-preview"
          ? "image-preview-overlay"
          : nested
            ? "bg-transparent"
            : 'bg-black/30 backdrop-blur-sm transition-none duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fill-mode-forwards data-closed:fade-out-0',
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  variant = "default",
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  variant?: "default" | "image-preview"
}) {
  const { t } = useI18n()
  return (
    <DialogPortal>
      <DialogOverlay variant={variant} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          variant === "image-preview"
            ? "image-preview fixed inset-0 z-50 outline-none"
            : "fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border bg-app-surface bg-clip-padding p-4 shadow-[var(--shadow-dialog)] transition-none duration-150 outline-none data-open:animate-[dialog-fade-in_150ms_ease-out] data-closed:animate-[dialog-fade-out_150ms_ease-in] data-[nested-dialog-open]:pointer-events-none data-[nested-dialog-open]:after:pointer-events-none data-[nested-dialog-open]:after:absolute data-[nested-dialog-open]:after:inset-0 data-[nested-dialog-open]:after:rounded-[inherit] data-[nested-dialog-open]:after:bg-black/20 data-[nested-dialog-open]:after:backdrop-blur-[1px] data-[nested-dialog-open]:after:content-[''] sm:rounded-lg",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon"
              />
            }
          >
            <XIcon
            />
            <span className="sr-only">{t('common.close')}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          Close
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-base leading-none font-medium",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

function PromptDialog({
  open,
  onClose,
  onConfirm,
  title,
  label,
  confirmText,
  cancelText,
  defaultValue = "",
}: {
  open: boolean
  onClose: () => void
  onConfirm: (value: string) => void
  title: React.ReactNode
  label: string
  confirmText: string
  cancelText: string
  defaultValue?: string
}) {
  const [value, setValue] = useState(defaultValue)

  React.useEffect(() => {
    if (open) {
      setValue(defaultValue)
    }
  }, [open, defaultValue])

  const handleConfirm = () => {
    onConfirm(value)
    onClose()
  }

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="prompt-input">{label}</Label>
          <Input
            id="prompt-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleConfirm()
            }}
            autoFocus
          />
        </div>
        <DialogFooter>
          <Button size="sm" variant="secondary" onClick={onClose}>
            {cancelText}
          </Button>
          <Button size="sm" variant="default" onClick={handleConfirm}>
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogNestingContext,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
  PromptDialog,
  useDialogNesting,
  useIsNestedDialog,
}
