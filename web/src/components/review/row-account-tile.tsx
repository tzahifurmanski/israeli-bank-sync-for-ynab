'use client';

import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { providerTile } from '@sync/session-card-view';

/**
 * The provider monogram at the start of a review row. Several accounts can share one provider
 * (two Isracard cards both read "IC"), so when the row's YNAB account name is known the tile is
 * labelled with it and shows it as a tooltip on hover. Without a name it stays decorative. The
 * review tables wrap their rows in a `TooltipProvider`.
 */
export function RowAccountTile({
  provider,
  accountName,
}: {
  provider: string;
  accountName: string | undefined;
}) {
  const tile = providerTile(provider);
  const tileClass = cn('mono-tile', tile.cls);
  const tileStyle = { width: 28, height: 28, fontSize: 10 };

  if (!accountName) {
    return (
      <div className={tileClass} style={tileStyle} aria-hidden="true">
        {tile.mono}
      </div>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className={tileClass} style={tileStyle} role="img" aria-label={accountName}>
          {tile.mono}
        </div>
      </TooltipTrigger>
      <TooltipContent>
        {/* dir="auto" so a Hebrew account name reads right to left. */}
        <span dir="auto">{accountName}</span>
      </TooltipContent>
    </Tooltip>
  );
}
