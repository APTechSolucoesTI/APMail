import { createContext, useContext, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

const IconsOnly = createContext(false);
/** Dense toolbars (e.g. bulk selection): every mail action shows only its icon + tooltip. */
export function MailActionIconsOnly({ children }: { children: ReactNode }) {
  return <IconsOnly.Provider value>{children}</IconsOnly.Provider>;
}

/** Mail actions keep visible names; small row controls can explicitly use only an icon. */
export function MailActionButton({
  label,
  text = label,
  iconOnly = false,
  children,
  ...props
}: ComponentProps<typeof Button> & { label: string; text?: string; iconOnly?: boolean }) {
  const icon = useContext(IconsOnly) || iconOnly;
  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            {...props}
            size={icon ? 'icon' : 'sm'}
            variant="mail-action"
            className={cn(
              icon ? 'sm:size-7' : 'sm:h-7 sm:gap-1 sm:px-2 sm:text-xs',
              props.className,
            )}
            aria-label={props['aria-label'] ?? label}
          >
            {children}
            {!icon && <span>{text}</span>}
          </Button>
        </TooltipTrigger>
        <TooltipContent sideOffset={6}>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
