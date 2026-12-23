"use client"

import * as React from "react"
import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"
import {
  useDismissOnSurfaceHide,
  useSurfaceVisible,
} from "@/components/ui/surface-visibility"

import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { ChevronRightIcon, CheckIcon } from "lucide-react"

function isEllipsisTruncated(element: HTMLElement): boolean {
  if (element.clientWidth <= 0) {
    return false
  }
  const style = window.getComputedStyle(element)
  const hasEllipsisStyle =
    style.textOverflow === "ellipsis" &&
    (style.overflowX === "hidden" || style.overflowX === "clip")
  const hasTruncateClass =
    element.classList.contains("truncate") ||
    element.classList.contains("text-ellipsis")
  return (hasEllipsisStyle || hasTruncateClass) && element.scrollWidth > element.clientWidth
}

function collectVisibleMenuText(node: HTMLElement): string {
  let text = ""
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent ?? ""
    } else if (child instanceof HTMLElement) {
      if (
        child.getAttribute("aria-hidden") === "true" ||
        child.dataset.slot === "dropdown-menu-shortcut"
      ) {
        continue
      }
      text += collectVisibleMenuText(child)
    }
  }
  return text
}

function getTruncatedMenuText(element: HTMLElement | null): string | null {
  if (!element) {
    return null
  }

  const texts: string[] = []
  const visit = (node: HTMLElement): void => {
    if (
      node.getAttribute("aria-hidden") === "true" ||
      node.dataset.slot === "dropdown-menu-shortcut"
    ) {
      return
    }
    if (isEllipsisTruncated(node)) {
      const text = collectVisibleMenuText(node).trim()
      if (text) {
        texts.push(text)
      }
      return
    }
    for (const child of node.children) {
      if (child instanceof HTMLElement) {
        visit(child)
      }
    }
  }

  visit(element)
  return texts.length > 0 ? texts.join("\n") : null
}

function getOverflowTooltipSide(element: HTMLElement | null): "left" | "right" {
  const subContent = element?.closest<HTMLElement>('[data-slot="dropdown-menu-sub-content"]')
  if (subContent?.dataset.side === "left") {
    return "left"
  }
  return "right"
}

function MenuItemOverflowTooltip({
  children,
}: {
  children: TooltipPrimitive.Trigger.Props["render"]
}) {
  const itemRef = React.useRef<HTMLElement | null>(null)
  const setItemRef = React.useCallback((node: HTMLElement | null) => {
    itemRef.current = node
  }, [])
  const [tooltipText, setTooltipText] = React.useState<string | null>(null)
  const [tooltipSide, setTooltipSide] = React.useState<"left" | "right">("right")

  return (
    <Tooltip
      disableHoverablePopup
      onOpenChange={(open, details) => {
        if (!open) {
          return
        }
        const nextText = getTruncatedMenuText(itemRef.current)
        if (!nextText) {
          details.cancel()
          return
        }
        setTooltipSide(getOverflowTooltipSide(itemRef.current))
        setTooltipText(nextText)
      }}
    >
      <TooltipPrimitive.Trigger
        ref={setItemRef}
        render={children}
      />
      <TooltipContent
        side={tooltipSide}
        sideOffset={8}
        className="pointer-events-none whitespace-pre-wrap"
      >
        {tooltipText}
      </TooltipContent>
    </Tooltip>
  )
}

// Font glyphs sit slightly above the center of their line box. Keep the
// correction on text only, so icons and menu hit areas retain their geometry.
function alignMenuText(children: React.ReactNode) {
  return React.Children.map(children, child =>
    typeof child === "string" || typeof child === "number"
      ? <span data-slot="menu-item-label" className="relative top-px">{child}</span>
      : child
  )
}

const menuPopupClassName = "z-50 max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 transition-none duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95"

function DropdownMenu({
  open,
  defaultOpen,
  onOpenChange,
  onOpenChangeComplete,
  actionsRef,
  ...props
}: MenuPrimitive.Root.Props) {
  const dismissProps = useDismissOnSurfaceHide({
    open,
    defaultOpen,
    onOpenChange,
    onOpenChangeComplete,
    actionsRef,
  })
  return (
    <MenuPrimitive.Root
      data-slot="dropdown-menu"
      open={open}
      defaultOpen={defaultOpen}
      {...dismissProps}
      {...props}
    />
  )
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  anchor,
  positionMethod,
  collisionPadding,
  collisionAvoidance,
  className,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset" | "anchor"
    | "positionMethod" | "collisionPadding" | "collisionAvoidance"
  >) {
  const visible = useSurfaceVisible()
  if (!visible) return null

  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        className="isolate z-50 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        anchor={anchor}
        positionMethod={positionMethod}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(menuPopupClassName, "w-(--anchor-width) min-w-32", className)}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  children,
  inset,
  variant = "default",
  size = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive"
  size?: "default" | "sm"
}) {
  return (
    <MenuItemOverflowTooltip>
      <MenuPrimitive.Item
        data-slot="dropdown-menu-item"
        data-inset={inset}
        data-variant={variant}
        data-size={size}
        className={cn(
          "group/dropdown-menu-item relative flex cursor-default items-center gap-1 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive",
          size === "sm" && "w-full px-2.5 py-1.5 text-left text-xs leading-4",
          className
        )}
        {...props}
      >
        {alignMenuText(children)}
      </MenuPrimitive.Item>
    </MenuItemOverflowTooltip>
  )
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuItemOverflowTooltip>
      <MenuPrimitive.SubmenuTrigger
        data-slot="dropdown-menu-sub-trigger"
        data-inset={inset}
        className={cn(
          "flex cursor-default items-center gap-1 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-popup-open:bg-accent data-popup-open:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
          className
        )}
        {...props}
      >
        {alignMenuText(children)}
        <ChevronRightIcon className="ml-auto text-muted-foreground/60" strokeWidth={1.5} />
      </MenuPrimitive.SubmenuTrigger>
    </MenuItemOverflowTooltip>
  )
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 8,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn("w-auto min-w-[96px] rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95", className )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuItemOverflowTooltip>
      <MenuPrimitive.CheckboxItem
        data-slot="dropdown-menu-checkbox-item"
        data-inset={inset}
        className={cn(
          "relative flex cursor-default items-center gap-1 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
          className
        )}
        checked={checked}
        {...props}
      >
        <span
          className="pointer-events-none absolute right-2 flex items-center justify-center"
          data-slot="dropdown-menu-checkbox-item-indicator"
        >
          <MenuPrimitive.CheckboxItemIndicator>
            <CheckIcon
            />
          </MenuPrimitive.CheckboxItemIndicator>
        </span>
        {alignMenuText(children)}
      </MenuPrimitive.CheckboxItem>
    </MenuItemOverflowTooltip>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuItemOverflowTooltip>
      <MenuPrimitive.RadioItem
        data-slot="dropdown-menu-radio-item"
        data-inset={inset}
        className={cn(
          "relative flex cursor-default items-center gap-1 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
          className
        )}
        {...props}
      >
        <span
          className="pointer-events-none absolute right-2 flex items-center justify-center"
          data-slot="dropdown-menu-radio-item-indicator"
        >
          <MenuPrimitive.RadioItemIndicator>
            <CheckIcon
            />
          </MenuPrimitive.RadioItemIndicator>
        </span>
        {alignMenuText(children)}
      </MenuPrimitive.RadioItem>
    </MenuItemOverflowTooltip>
  )
}

function DropdownMenuSeparator({
  className,
  inset = false,
  ...props
}: MenuPrimitive.Separator.Props & { inset?: boolean }) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      data-inset={inset || undefined}
      className={cn("h-px bg-border", inset ? "mx-0 my-0.5" : "-mx-1 my-1", className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "relative top-px ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  menuPopupClassName,
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
