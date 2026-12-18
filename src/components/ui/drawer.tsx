"use client";

import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";

import { useI18n } from "@/hooks/useI18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DialogNestingContext, useDialogNesting, useIsNestedDialog } from "@/components/ui/dialog";
import { XIcon } from "lucide-react";

function Drawer({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: DialogPrimitive.Root.Props) {
  const { nestingValue, handleOpenChange } = useDialogNesting(
    open,
    defaultOpen,
    onOpenChange,
  );
  return (
    <DialogNestingContext.Provider value={nestingValue}>
      <DialogPrimitive.Root
        data-slot="drawer"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </DialogNestingContext.Provider>
  );
}

function DrawerTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="drawer-trigger" {...props} />;
}

function DrawerPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="drawer-portal" {...props} />;
}

function DrawerClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="drawer-close" {...props} />;
}

function DrawerOverlay({
  className,
  forceRender = true,
  ...props
}: DialogPrimitive.Backdrop.Props) {
  const nested = useIsNestedDialog();
  return (
    <DialogPrimitive.Backdrop
      data-slot="drawer-overlay"
      data-nested={nested ? "" : undefined}
      forceRender={forceRender}
      className={cn(
        "fixed inset-0 z-50",
        nested
          ? "bg-transparent"
          : "bg-black/30 backdrop-blur-sm transition-opacity duration-200 data-starting-style:opacity-0 data-ending-style:opacity-0",
        className
      )}
      {...props}
    />
  );
}

function DrawerContent({
  className,
  children,
  showCloseButton = true,
  keepMounted = false,
  closeButtonClassName,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  keepMounted?: boolean;
  closeButtonClassName?: string;
}) {
  const { t } = useI18n();
  return (
    <DrawerPortal keepMounted={keepMounted}>
      <DrawerOverlay />
      <DialogPrimitive.Popup
        data-slot="drawer-content"
        className={cn(
          "fixed top-0 right-0 z-50 flex h-full w-[360px] max-w-[90vw] flex-col gap-2 rounded-l-xl border-l border-app-border bg-background bg-clip-padding p-4 shadow-[var(--shadow-dialog)] outline-none transition-opacity duration-150 data-starting-style:opacity-0 data-ending-style:opacity-0 data-[nested-dialog-open]:pointer-events-none data-[nested-dialog-open]:after:pointer-events-none data-[nested-dialog-open]:after:absolute data-[nested-dialog-open]:after:inset-0 data-[nested-dialog-open]:after:rounded-[inherit] data-[nested-dialog-open]:after:bg-black/20 data-[nested-dialog-open]:after:backdrop-blur-[1px] data-[nested-dialog-open]:after:content-['']",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="drawer-close"
            render={
              <Button
                variant="ghost"
                className={cn("absolute top-4 right-4", closeButtonClassName)}
                size="icon"
              />
            }
          >
            <XIcon />
            <span className="sr-only">{t("common.close")}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DrawerPortal>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn("flex flex-col gap-2 pr-12", className)}
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn(
        "mt-auto flex flex-col-reverse gap-2 pt-3 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  );
}

function DrawerTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="drawer-title"
      className={cn(
        "font-heading text-base leading-none font-medium",
        className
      )}
      {...props}
    />
  );
}

export {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerOverlay,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
};
