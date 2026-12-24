import Link from 'next/link';
import { Inbox } from 'lucide-react';

export function NoSessions() {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <div className="rounded-full bg-surface-raised p-4 mb-4">
        <Inbox className="h-10 w-10 text-text-muted" />
      </div>
      <h2 className="text-lg font-semibold text-text-primary">No sync sessions yet</h2>
      <p className="text-sm text-text-secondary mt-1 max-w-md">
        Run a bank sync from the{' '}
        <Link href="/" className="text-primary underline underline-offset-2">
          dashboard
        </Link>{' '}
        to create a review session
      </p>
    </div>
  );
}
