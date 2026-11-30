'use client';

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';

interface SectionHeaderProps {
  title: string;
  count: number;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

export function SectionHeader({ title, count, defaultOpen = true, children }: SectionHeaderProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-6 py-2 bg-surface-raised text-sm font-medium text-text-secondary hover:text-text-primary transition-colors"
      >
        <ChevronRight className={`h-4 w-4 transition-transform ${open ? 'rotate-90' : ''}`} />
        {title} ({count})
      </button>
      {open && children}
    </div>
  );
}
