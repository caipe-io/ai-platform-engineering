"use client";

import type { CSSProperties, ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { getGradientStyle } from "@/lib/gradient-themes";
import { resolveAgentTheme, type AgentAvatarAgent } from "./AgentAvatar";

function AgentCatalogCardLayout({ label, gradient, activation, heading, children, footer }: {
  label?: string;
  gradient?: CSSProperties;
  activation?: ReactNode;
  heading: ReactNode;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <article aria-label={label} className="relative isolate flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card transition-colors hover:border-primary/40">
      {activation}
      <header className="relative isolate flex items-start gap-2.5 border-b p-3">
        {gradient && <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 opacity-[0.08] dark:opacity-[0.12]" style={gradient} />}
        {heading}
      </header>
      <div className="flex flex-1 flex-col min-w-0 gap-2 p-3 text-sm [overflow-wrap:anywhere] [&_button]:relative [&_button]:z-20 [&_button:disabled]:pointer-events-auto [&_a]:relative [&_a]:z-20">
        {children}
        <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">{footer}</div>
      </div>
    </article>
  );
}

export function AgentCatalogCard({ name, ariaLabel, agent, identity, subtitle, children, footer, onActivate, activationDisabled = false }: {
  name: string; ariaLabel?: string; agent?: AgentAvatarAgent; identity: ReactNode; subtitle?: ReactNode; children: ReactNode; footer: ReactNode; onActivate?: (trigger: HTMLButtonElement) => void; activationDisabled?: boolean;
}) {
  const { theme, custom } = resolveAgentTheme(agent);
  return (
    <AgentCatalogCardLayout
      label={ariaLabel || name}
      gradient={getGradientStyle(theme, custom)}
      activation={onActivate && <button type="button" aria-label={`Open ${name}`} disabled={activationDisabled} onClick={event => onActivate(event.currentTarget)} className="absolute inset-0 z-10 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait" />}
      heading={<>
        {identity}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold [overflow-wrap:anywhere]">{name}</h2>
          {subtitle && <div className="mt-1 text-xs text-muted-foreground">{subtitle}</div>}
        </div>
      </>}
      footer={footer}
    >
      {children}
    </AgentCatalogCardLayout>
  );
}

export function AgentCatalogCardSkeleton() {
  return (
    <AgentCatalogCardLayout
      heading={<>
        <Skeleton className="size-9 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1 space-y-2">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      </>}
      footer={<>
        <Skeleton className="h-8 w-20 rounded-md" />
        <Skeleton className="h-8 w-12 rounded-md" />
      </>}
    >
      <div className="space-y-1">
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-4/5" />
      </div>
      <Skeleton className="h-3 w-1/2" />
      <div className="flex gap-1.5">
        <Skeleton className="h-5 w-20 rounded-full" />
        <Skeleton className="h-5 w-12 rounded-full" />
      </div>
    </AgentCatalogCardLayout>
  );
}
