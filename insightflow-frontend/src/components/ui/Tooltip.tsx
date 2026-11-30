import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';

export interface TooltipProps {
  content: string;
  children: React.ReactNode;
  position?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
  disabled?: boolean;
  /** Allow click/tap to toggle tooltip (useful for non-interactive elements on touch devices). */
  toggleOnClick?: boolean;
  /** Optional synchronous guard evaluated right before opening (e.g. dynamic truncation check). */
  onBeforeOpen?: () => boolean;
  /** Externally controlled open signal (e.g. when an interactive ancestor receives keyboard focus). */
  externalOpen?: boolean;
  /** Called when the tooltip is dismissed via Escape or outside pointer press. */
  onDismiss?: () => void;
}

interface Coords {
  top: number;
  left: number;
  placement: 'top' | 'bottom' | 'left' | 'right';
}

export function Tooltip({
  content,
  children,
  position = 'top',
  className,
  disabled = false,
  toggleOnClick = false,
  onBeforeOpen,
  externalOpen = false,
  onDismiss,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedAtRef = useRef<number>(0);
  const isTouchRef = useRef<boolean>(false);
  const tooltipId = useId();

  const isOpen = (open || externalOpen) && !disabled && Boolean(content);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      setOpen(false);
    }, 80);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const gap = 8;
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tooltipRect = tooltipRef.current?.getBoundingClientRect();
    const tipW = tooltipRect?.width ?? 240;
    const tipH = tooltipRect?.height ?? 36;

    let placement = position;
    if (placement === 'top' && rect.top - tipH - gap < margin) {
      if (rect.bottom + tipH + gap <= vh - margin || vh - rect.bottom > rect.top) {
        placement = 'bottom';
      }
    } else if (placement === 'bottom' && rect.bottom + tipH + gap > vh - margin) {
      if (rect.top - tipH - gap >= margin || rect.top > vh - rect.bottom) {
        placement = 'top';
      }
    } else if (placement === 'left' && rect.left - tipW - gap < margin) {
      if (rect.right + tipW + gap <= vw - margin || vw - rect.right > rect.left) {
        placement = 'right';
      }
    } else if (placement === 'right' && rect.right + tipW + gap > vw - margin) {
      if (rect.left - tipW - gap >= margin || rect.left > vw - rect.right) {
        placement = 'left';
      }
    }

    let top = 0;
    let left = 0;

    if (placement === 'top') {
      top = rect.top - tipH - gap;
      left = rect.left + rect.width / 2 - tipW / 2;
    } else if (placement === 'bottom') {
      top = rect.bottom + gap;
      left = rect.left + rect.width / 2 - tipW / 2;
    } else if (placement === 'left') {
      top = rect.top + rect.height / 2 - tipH / 2;
      left = rect.left - tipW - gap;
    } else {
      top = rect.top + rect.height / 2 - tipH / 2;
      left = rect.right + gap;
    }

    const maxLeft = Math.max(margin, vw - tipW - margin);
    const maxTop = Math.max(margin, vh - tipH - margin);
    left = Math.min(Math.max(left, margin), maxLeft);
    top = Math.min(Math.max(top, margin), maxTop);

    setCoords((prev) =>
      prev && prev.top === top && prev.left === left && prev.placement === placement
        ? prev
        : { top, left, placement }
    );
  }, [position]);

  useLayoutEffect(() => {
    if (!isOpen) {
      setCoords(null);
      return;
    }
    updatePosition();
  }, [isOpen, content, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;

    const handleScrollOrResize = () => updatePosition();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancelClose();
        setOpen(false);
        onDismiss?.();
      }
    };
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      const inTrigger = triggerRef.current?.contains(target);
      const inTooltip = tooltipRef.current?.contains(target);
      if (!inTrigger && !inTooltip) {
        cancelClose();
        setOpen(false);
        onDismiss?.();
      }
    };

    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);

    return () => {
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [isOpen, updatePosition, onDismiss, cancelClose]);

  const canOpen = () => {
    if (!content) return false;
    if (onBeforeOpen) return onBeforeOpen();
    return !disabled;
  };

  const show = () => {
    cancelClose();
    if (canOpen()) {
      if (!open) {
        openedAtRef.current = Date.now();
      }
      setOpen(true);
    }
  };
  const hide = () => {
    scheduleClose();
  };
  const hideImmediate = () => {
    cancelClose();
    setOpen(false);
  };

  const tooltipNode =
    isOpen && typeof document !== 'undefined'
      ? createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            style={{
              top: coords?.top ?? 0,
              left: coords?.left ?? 0,
              visibility: coords ? 'visible' : 'hidden',
            }}
            className={cn(
              'pointer-events-auto fixed z-[100] max-w-[min(24rem,calc(100vw-1rem))] break-words whitespace-normal rounded-[var(--radius-sm)] border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2.5 py-1.5 text-xs font-medium leading-snug text-[hsl(var(--popover-foreground))] shadow-[var(--shadow-md)]'
            )}
          >
            {content}
          </span>,
          document.body
        )
      : null;

  return (
    <>
      <span
        ref={triggerRef}
        className={cn('inline-flex min-w-0 max-w-full', className)}
        aria-describedby={isOpen ? tooltipId : undefined}
        onTouchStart={() => {
          isTouchRef.current = true;
        }}
        onMouseEnter={() => {
          if (isTouchRef.current) return;
          show();
        }}
        onMouseLeave={() => {
          if (isTouchRef.current) return;
          hide();
        }}
        onFocus={show}
        onBlur={hideImmediate}
        onClick={
          toggleOnClick
            ? (e) => {
                e.stopPropagation();
                cancelClose();
                isTouchRef.current = false;
                if (open) {
                  // Do not immediately close a tooltip that was just opened by mouseenter on the same click
                  if (Date.now() - openedAtRef.current > 300) {
                    setOpen(false);
                  }
                } else if (canOpen()) {
                  openedAtRef.current = Date.now();
                  setOpen(true);
                }
              }
            : undefined
        }
      >
        {children}
      </span>
      {tooltipNode}
    </>
  );
}

export interface TruncatedTextProps {
  text: string;
  className?: string;
  as?: 'span' | 'p' | 'div';
  position?: 'top' | 'bottom' | 'left' | 'right';
  /** Set true when rendered inside an already-interactive element like a Link or Button. */
  interactive?: boolean;
}

export function TruncatedText({
  text,
  className,
  as: Component = 'span',
  position = 'top',
  interactive = false,
}: TruncatedTextProps) {
  const textRef = useRef<HTMLElement>(null);
  const [isTruncated, setIsTruncated] = useState(false);
  const [ancestorFocused, setAncestorFocused] = useState(false);

  const checkTruncation = useCallback(() => {
    const el = textRef.current;
    if (!el) return false;
    const truncated = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
    setIsTruncated(truncated);
    return truncated;
  }, []);

  useLayoutEffect(() => {
    checkTruncation();
    const el = textRef.current;
    if (!el) return;

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => checkTruncation());
      observer.observe(el);
    }

    let cancelled = false;
    if (typeof document !== 'undefined' && 'fonts' in document) {
      document.fonts.ready.then(() => {
        if (!cancelled) checkTruncation();
      });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [text, checkTruncation]);

  useEffect(() => {
    const el = textRef.current;
    if (!el || !interactive) return;

    const interactiveParent = el.closest('a, button, [role="button"], [tabindex]');
    if (!interactiveParent) return;

    const handleFocus = () => {
      if (checkTruncation()) {
        setAncestorFocused(true);
      }
    };
    const handleBlur = () => {
      setAncestorFocused(false);
    };

    interactiveParent.addEventListener('focus', handleFocus);
    interactiveParent.addEventListener('blur', handleBlur);
    return () => {
      interactiveParent.removeEventListener('focus', handleFocus);
      interactiveParent.removeEventListener('blur', handleBlur);
    };
  }, [interactive, checkTruncation]);

  const isBlock = Component !== 'span';

  return (
    <Tooltip
      content={text}
      position={position}
      disabled={!isTruncated}
      onBeforeOpen={checkTruncation}
      toggleOnClick={!interactive}
      externalOpen={ancestorFocused}
      onDismiss={() => setAncestorFocused(false)}
      className={isBlock ? 'flex w-full min-w-0' : undefined}
    >
      <Component
        ref={textRef as React.RefObject<never>}
        tabIndex={!interactive && isTruncated ? 0 : undefined}
        className={cn(
          'block w-full min-w-0 truncate',
          !interactive && isTruncated && 'cursor-help focus-ring rounded-[var(--radius-sm)]',
          className
        )}
      >
        {text}
      </Component>
    </Tooltip>
  );
}
