'use client';

import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useSessionStore, type SessionSummary } from '@/stores/session-store';
import { isSessionDone } from '@sync/types';
import { SessionCard } from '@/components/session/session-card';
import { NoSessions } from '@/components/empty-states/no-sessions';

export default function Sessions() {
  // Three selectors, not a whole-store destructure — the old `useSessionStore()` call
  // re-rendered this page on ANY store change anywhere (a search keystroke on another screen,
  // a row toggle in review), not just the three fields it actually reads.
  const sessions = useSessionStore((s) => s.sessions);
  const loading = useSessionStore((s) => s.loading);
  const fetchSessions = useSessionStore((s) => s.fetchSessions);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    void fetchSessions();
  }, [fetchSessions]);

  // "Done" = imported OR closed (finished with nothing to import) — both belong in history.
  const activeSessions = sessions.filter((s: SessionSummary) => !isSessionDone(s.status));
  const importedSessions = sessions.filter((s: SessionSummary) => isSessionDone(s.status));

  // Sort most recent first
  const sortedActive = [...activeSessions].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  const sortedImported = [...importedSessions].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  return (
    <div className="max-w-7xl mx-auto p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Sync sessions</h1>
      <p className="text-text-secondary mt-1 mb-6">Review and import synced transactions to YNAB</p>

      {loading && sessions.length === 0 ? (
        <div className="flex items-center justify-center py-24">
          <div className="h-6 w-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
        </div>
      ) : sessions.length === 0 ? (
        <NoSessions />
      ) : (
        <>
          {sortedActive.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
              {sortedActive.map((session) => (
                <SessionCard key={session.id} session={session} />
              ))}
            </div>
          )}

          {sortedImported.length > 0 && (
            <div>
              <button
                onClick={() => setShowHistory(!showHistory)}
                className="flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary transition-colors mb-3"
              >
                <ChevronRight
                  className={`h-4 w-4 transition-transform ${showHistory ? 'rotate-90' : ''}`}
                />
                History ({sortedImported.length})
              </button>
              {showHistory && (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {sortedImported.map((session) => (
                    <SessionCard key={session.id} session={session} />
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
