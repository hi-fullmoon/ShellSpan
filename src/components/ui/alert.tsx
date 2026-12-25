import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const UNTITLED_DESCRIPTION_FOREGROUND =
  "[&:not(:has([data-slot=alert-title]:not(.sr-only)))]:*:data-[slot=alert-description]:text-foreground"

// Align to the first text line. Notices with padded text can add the same inset
// without replacing the line-height calculation (including when text wraps).
const alertVariants = cva(
  "group/alert relative grid w-full rounded-lg border text-left [--alert-icon-inset:0px] has-data-[slot=alert-action]:relative has-data-[slot=alert-action]:pr-18 has-[>svg]:grid-cols-[auto_1fr] *:[svg]:self-start *:[svg]:translate-y-[calc((1lh-100%)/2+var(--alert-icon-inset))] *:[svg]:text-current",
  {
    variants: {
      variant: {
        default: "border-border bg-card text-card-foreground",
        info:
          `border-border bg-card text-foreground *:[svg]:text-primary ${UNTITLED_DESCRIPTION_FOREGROUND}`,
        subtle:
          "border-transparent bg-transparent text-[color:var(--app-primary)] *:data-[slot=alert-description]:text-current",
        warning:
          `border-border bg-card text-foreground *:[svg]:text-app-warning ${UNTITLED_DESCRIPTION_FOREGROUND}`,
        destructive:
          "border-border bg-card text-destructive *:data-[slot=alert-description]:text-destructive/90 *:[svg]:text-destructive",
        destructiveSubtle:
          `border-border bg-card text-foreground *:[svg]:text-destructive ${UNTITLED_DESCRIPTION_FOREGROUND}`,
      },
      size: {
        default: "gap-1 px-3 py-2.5 text-sm has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-4",
        sm: "gap-0.5 px-2 py-1.5 text-xs has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-3.5",
        xs: "gap-0 px-1.5 py-1 text-xs has-[>svg]:gap-x-1 *:[svg:not([class*='size-'])]:size-3.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Alert({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-variant={variant}
      data-size={size}
      role="alert"
      className={cn(alertVariants({ variant, size }), className)}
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
