import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const UNTITLED_DESCRIPTION_FOREGROUND =
  "[&:not(:has([data-slot=alert-title]:not(.sr-only)))]:*:data-[slot=alert-description]:text-foreground"

// Align to the first text line. Notices with padded text can add the same inset
// without replacing the line-height calculation (including when text wraps).
const alertVariants = cva(
  "group/alert relative grid w-full text-left [--alert-icon-inset:0px] has-data-[slot=alert-action]:relative has-data-[slot=alert-action]:pr-18 has-[>svg]:grid-cols-[auto_1fr] *:[svg]:self-start *:[svg]:translate-y-[calc((1lh-100%)/2+var(--alert-icon-inset))] *:[svg]:text-current",
  {
    variants: {
      variant: {
        default: "text-card-foreground",
        info:
          `text-foreground *:[svg]:text-primary ${UNTITLED_DESCRIPTION_FOREGROUND}`,
        subtle:
          "text-[color:var(--app-primary)] *:data-[slot=alert-description]:text-current",
        warning:
          `text-foreground *:[svg]:text-app-warning ${UNTITLED_DESCRIPTION_FOREGROUND}`,
        destructive:
          "text-destructive *:data-[slot=alert-description]:text-destructive/90 *:[svg]:text-destructive",
        destructiveSubtle:
          `text-foreground *:[svg]:text-destructive ${UNTITLED_DESCRIPTION_FOREGROUND}`,
      },
      surface: {
        card: "rounded-lg border border-border bg-card",
        soft: "rounded-lg border-0 bg-muted/70 dark:bg-muted/85",
      },
      size: {
        default: "gap-1 px-3 py-2.5 text-sm has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-4",
        sm: "gap-0.5 px-2 py-1.5 text-xs has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-3.5",
        xs: "gap-0 px-1.5 py-1 text-xs has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-3.5",
      },
    },
    compoundVariants: [
      {
        surface: "soft",
        size: "sm",
        className: "px-2.5",
      },
      {
        variant: "subtle",
        className: "border-transparent bg-transparent",
      },
    ],
    defaultVariants: {
      variant: "default",
      surface: "card",
      size: "default",
    },
  }
)

function Alert({
  className,
  variant = "default",
  surface = "card",
  size = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-variant={variant}
      data-surface={surface}
      data-size={size}
      role="alert"
      className={cn(alertVariants({ variant, surface, size }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        "font-medium group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        "text-sm text-muted-foreground group-has-[>svg]/alert:col-start-2 group-data-[size=sm]/alert:text-xs group-data-[size=xs]/alert:text-xs [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4",
        className
      )}
      {...props}
    />
  )
}

function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-action"
      className={cn("absolute top-2 right-2", className)}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, AlertAction }
