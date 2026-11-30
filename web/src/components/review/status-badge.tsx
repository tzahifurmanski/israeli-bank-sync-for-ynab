'use client';

import { Sparkles, History } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { sourceChip, type SourceChipVariant } from '@sync/review-table-view';
import { AGENT_SOURCE } from '@sync/agent-proposal';

/**
 * variant → chip colours (paired with an icon + label, never colour alone).
 * Dark "ink" tokens on a soft tint keep small-text contrast ≥ WCAG AA, matching
 * the session-card badge idiom (`text-[color:var(--*-ink)]`).
 */
const VARIANT_CLASS: Record<SourceChipVariant, string> = {
  history: 'bg-surface-raised text-text-secondary border-border',
  ai: 'bg-primary/10 text-[color:var(--brand-ink)] border-primary/25',
  manual: 'bg-surface-raised text-text-secondary border-border',
  none: 'bg-error/12 text-[color:var(--neg-ink)] border-error/25',
};

interface StatusBadgeProps {
  source: string | undefined;
  /** When present, shown as a tooltip explaining the suggestion. */
  reason?: string | undefined;
}

/**
 * The category-source chip (History / AI / Manual / "Needs category"). Lives in
 * the category cell; label + icon + colour come from the tested `sourceChip`
 * helper. When a `reason` is given it is surfaced as a tooltip (the review
 * table is wrapped in a `TooltipProvider`).
 */
/**
 * The neutral "Agent" chip beside a payee or a memo that is still the value an AI agent proposed
 * through the review MCP server (DECISIONS #131), with the agent's reason as its tooltip. The
 * caller decides whether to show it (`agentOwnsPayee` / `agentOwnsMemo`); the category cell's
 * own chip says "Agent" through `categoryChip` instead.
 */
export function AgentProposalChip({ reason }: { reason: string | undefined }) {
  return (
    <div className="mt-1" data-testid="agent-proposal-chip">
      <StatusBadge source={AGENT_SOURCE} reason={reason} />
    </div>
  );
}

export function StatusBadge({ source, reason }: StatusBadgeProps) {
  const chip = sourceChip(source);

  const badge = (
    <Badge className={`${VARIANT_CLASS[chip.variant]} text-[10px]`}>
      {chip.icon === 'sparkle' && <Sparkles />}
      {chip.icon === 'history' && <History />}
      {chip.label}
    </Badge>
  );

  if (!reason) return badge;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">{badge}</span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}
