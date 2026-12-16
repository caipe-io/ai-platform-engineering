"use client";

import { useApplicationNavigation } from "@/components/layout/ApplicationNavigationContext";
import { pushWithNavigationProgress } from "@/lib/navigation-progress";
import { isPlatformHelperTargetId, PLATFORM_HELPER_TARGETS, type PlatformHelperTargetId } from "@/lib/product-tour-catalog";
import { spotlightBounds, type SpotlightBounds } from "@/lib/spotlight-geometry";
import { useUnsavedChangesStore } from "@/store/unsaved-changes-store";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

const TARGET_WAIT_MS = 5_000;
const NAVIGATION_WAIT_MS = 10_000;
const HIGHLIGHT_MS = 6_000;

interface Request {
  id: PlatformHelperTargetId;
  origin: string;
  destination: URL | null;
  guarded: boolean;
}

interface Cue {
  message: string;
  bounds: SpotlightBounds | null;
}

function visibleTarget(selector: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).find(element => {
    if (element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], :disabled')) return false;
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && window.getComputedStyle(element).visibility === "visible";
  });
}

export function usePlatformHelperSpotlight({
  pathname,
  onReveal,
}: {
  pathname: string;
  onReveal: () => void;
}) {
  const router = useRouter();
  const openMobileNavigation = useApplicationNavigation()?.openMobileNavigation;
  const [request, setRequest] = useState<Request | null>(null);
  const [cue, setCue] = useState<Cue | null>(null);

  function showTarget(id: unknown) {
    if (!isPlatformHelperTargetId(id)) return;
    const { href, target } = PLATFORM_HELPER_TARGETS[id];
    const url = href ? new URL(href, window.location.origin) : null;
    const origin = pathname + window.location.search;
    const destination = url && url.pathname + url.search !== origin && !visibleTarget(target) ? url : null;
    const changes = useUnsavedChangesStore.getState();
    const guarded = Boolean(destination && changes.hasUnsavedChanges);

    onReveal();
    setCue(null);
    setRequest({ id, origin, destination, guarded });
    if (destination) {
      const href = destination.pathname + destination.search;
      if (guarded) changes.requestNavigation(href);
      else pushWithNavigationProgress(router, href);
    }
  }

  useEffect(() => {
    if (!request) return;
    const { id, origin, destination, guarded } = request;
    const { href, label, target } = PLATFORM_HELPER_TARGETS[id];
    const destinationHref = destination ? destination.pathname + destination.search : null;
    let navigationDeadline = guarded ? undefined : Date.now() + NAVIGATION_WAIT_MS;
    let targetDeadline: number | undefined;
    let shownAt: number | undefined;
    let removeStatus: ReturnType<typeof setTimeout> | undefined;
    let previousBounds: SpotlightBounds | null = null;
    let previousElement: HTMLElement | undefined;
    let scrolledElement: HTMLElement | undefined;
    let openedDrawer = false;
    let frame: number;

    function stopTracking() {
      window.clearInterval(watch);
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", queueUpdate);
      window.removeEventListener("scroll", queueUpdate, true);
    }

    function finish() {
      setCue(null);
      setRequest(null);
    }

    function unavailable() {
      stopTracking();
      setCue({ message: `${label} is unavailable on this page.`, bounds: null });
      removeStatus = setTimeout(finish, HIGHLIGHT_MS);
    }

    function update() {
      const now = Date.now();
      const location = window.location.pathname + window.location.search;
      const changes = useUnsavedChangesStore.getState();
      if (guarded && navigationDeadline === undefined) {
        if (changes.pendingNavigationHref === destinationHref) return;
        if (changes.hasUnsavedChanges) return finish();
        navigationDeadline = now + NAVIGATION_WAIT_MS;
      }
      if (location !== (destinationHref ?? origin)) {
        if (shownAt !== undefined || !destination) return finish();
        if (location !== origin) return unavailable();
        if (now >= (navigationDeadline ?? now)) return unavailable();
        return;
      }

      if (shownAt !== undefined && now - shownAt >= HIGHLIGHT_MS) return finish();
      targetDeadline ??= now + TARGET_WAIT_MS;
      const element = visibleTarget(target);

      if (href === null && !element && !openedDrawer && openMobileNavigation &&
          document.querySelector(target) && visibleTarget('[data-tour="application-navigation-menu"]')) {
        openedDrawer = true;
        openMobileNavigation();
      }

      if (element) {
        const rect = element.getBoundingClientRect();
        const bounds = spotlightBounds(rect);
        const x = (Math.max(0, rect.left) + Math.min(window.innerWidth, rect.right)) / 2;
        const y = (Math.max(0, rect.top) + Math.min(window.innerHeight, rect.bottom)) / 2;
        const hit = bounds ? document.elementFromPoint(x, y) : null;

        if (bounds && hit && element.contains(hit)) {
          if (shownAt === undefined) {
            shownAt = now;
            if (element.tabIndex >= 0) element.focus({ preventScroll: true });
          }
          if (!previousBounds || previousBounds.left !== bounds.left ||
              previousBounds.top !== bounds.top || previousBounds.width !== bounds.width ||
              previousBounds.height !== bounds.height) {
            previousBounds = bounds;
            setCue({ message: `Highlighted ${label}.`, bounds });
          }
          previousElement = element;
          return;
        }

        if (shownAt === undefined && scrolledElement !== element) {
          scrolledElement = element;
          element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
      }

      if (shownAt !== undefined) {
        if (element !== previousElement) return finish();
        if (previousBounds) {
          previousBounds = null;
          setCue(null);
        }
      } else if (now >= targetDeadline) {
        unavailable();
      }
    }

    function queueUpdate() {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(update);
    }

    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") finish();
    }

    queueUpdate();
    const watch = window.setInterval(queueUpdate, 100);
    window.addEventListener("resize", queueUpdate);
    window.addEventListener("scroll", queueUpdate, true);
    window.addEventListener("keydown", dismiss);
    return () => {
      stopTracking();
      clearTimeout(removeStatus);
      window.removeEventListener("keydown", dismiss);
    };
  }, [openMobileNavigation, request]);

  const spotlight = (
    <>
      <p role="status" className="sr-only">{cue?.message}</p>
      {cue && createPortal(cue.bounds ? (
        <div
          aria-hidden="true"
          data-testid="platform-helper-spotlight"
          className="pointer-events-none fixed z-[80] rounded-lg border-2 border-primary ring-2 ring-primary-foreground"
          style={cue.bounds}
        />
      ) : (
        <p aria-hidden="true" className="pointer-events-none fixed bottom-4 left-4 z-[80] max-w-[calc(100vw-2rem)] rounded-lg border bg-card px-3 py-2 text-sm text-card-foreground shadow-lg">
          {cue.message}
        </p>
      ), document.body)}
    </>
  );

  return { showTarget, spotlight };
}
