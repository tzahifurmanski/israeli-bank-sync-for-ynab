'use client';

/* ============================================================
   The dashboard's view of the live config files (DECISIONS #122), in two
   weights:

   - ConfigNotice: an attention notice, ONLY for a file that is invalid or has
     warnings (keys the app passes over), naming just those files. A missing
     optional file (provider rules, category rules, payee aliases) is a valid
     state — no rules (DECISIONS #92) — and never raises it, so a fresh checkout
     is not greeted with a problem it does not have. Dismissible: remembered per
     browser for exactly this set of problems, so a NEW problem shows again.
   - ConfigFilesDisclosure: a quiet, collapsed "Configuration files" list of
     every file's state, missing ones included ("Not present — no category
     conventions"), for whoever wants to look.

   A missing config/accounts.json is not either of these: the page's own empty
   state covers it.
   ============================================================ */

import { useState } from 'react';
import { ChevronRight, FileWarning, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ConfigFileReport } from '@sync/config-files';

const DISMISS_KEY = 'ynab-sync.config-notice.dismissed';

/** A file that needs the user's attention: it cannot be used, or the app passes part of it over. */
function needsAttention(file: ConfigFileReport): boolean {
  return file.status === 'invalid' || (file.warnings?.length ?? 0) > 0;
}

/** The files the attention notice names, in report order. */
export function filesNeedingAttention(files: readonly ConfigFileReport[]): ConfigFileReport[] {
  return files.filter(needsAttention);
}

/** The problems a dismissal covers: a different set of problems is a new notice. */
export function noticeSignature(files: readonly ConfigFileReport[]): string {
  return JSON.stringify(
    filesNeedingAttention(files).map((f) => [f.file, f.status, f.reason ?? '', f.warnings ?? []])
  );
}

/** Whether the attention notice has anything to say: a file invalid or with warnings. */
export function hasConfigNotice(files: readonly ConfigFileReport[]): boolean {
  return files.some(needsAttention);
}

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISS_KEY);
  } catch {
    return null; // silent-ok: storage is blocked, so the notice simply shows
  }
}

function writeDismissed(signature: string): void {
  try {
    window.localStorage.setItem(DISMISS_KEY, signature);
  } catch {
    /* silent-ok: storage is blocked, so dismissed for this view only */
  }
}

const STATUS_PILL: Record<ConfigFileReport['status'], { label: string; cls: string }> = {
  ok: { label: 'OK', cls: 'bg-success/12 text-[color:var(--pos-ink)]' },
  missing: { label: 'Not present', cls: 'bg-surface-raised text-text-secondary' },
  invalid: { label: 'Invalid', cls: 'bg-error/12 text-[color:var(--neg-ink)]' },
};

/** One file: its state, its name, and what the server said about it (never a value from it). */
function ConfigFileRow({ file }: { file: ConfigFileReport }) {
  const detail =
    file.reason !== undefined || file.advice !== undefined || file.warnings !== undefined;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span
        className={cn(
          'rounded-full px-2 py-0.5 text-xs font-semibold',
          STATUS_PILL[file.status].cls
        )}
      >
        {STATUS_PILL[file.status].label}
      </span>
      <code className="text-[13px] text-text-primary">{file.file}</code>
      {detail && (
        <span className="basis-full break-words text-text-secondary">
          {file.reason && <>The file {file.reason}. </>}
          {file.advice}
          {file.warnings && <> Passed over: {file.warnings.join('; ')}.</>}
        </span>
      )}
    </li>
  );
}

/** The attention notice: only the files that are invalid or have warnings. */
export function ConfigNotice({ files }: { files: readonly ConfigFileReport[] }) {
  const signature = noticeSignature(files);
  const [dismissed, setDismissed] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : readDismissed()
  );
  const problems = filesNeedingAttention(files);
  if (problems.length === 0 || dismissed === signature) return null;

  const invalid = problems.some((f) => f.status === 'invalid');
  return (
    <div className="mx-auto max-w-[1180px] px-7 pt-6">
      <section
        role={invalid ? 'alert' : 'status'}
        aria-labelledby="config-notice-title"
        className="flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning/12 px-5 py-4 shadow-[var(--sh-1)]"
      >
        <FileWarning
          className="mt-0.5 size-[18px] shrink-0 text-[color:var(--warn-ink)]"
          strokeWidth={2.2}
        />
        <div className="min-w-0 flex-1 text-sm leading-relaxed">
          <h2 id="config-notice-title" className="font-semibold text-[color:var(--warn-ink)]">
            {invalid
              ? 'A configuration file needs a fix'
              : 'The app passes part of a configuration file over'}
          </h2>
          <ul className="mt-2 flex flex-col gap-2">
            {problems.map((f) => (
              <ConfigFileRow key={f.file} file={f} />
            ))}
          </ul>
        </div>
        <button
          type="button"
          onClick={() => {
            writeDismissed(signature);
            setDismissed(signature);
          }}
          aria-label="Dismiss the configuration notice"
          className="grid size-7 shrink-0 place-items-center rounded-full text-[color:var(--warn-ink)] transition hover:bg-warning/20"
        >
          <X className="size-4" strokeWidth={2.4} />
        </button>
      </section>
    </div>
  );
}

/**
 * Every file's state, collapsed by default, in the review screen's section-header pattern (a
 * chevron that turns when open). Quiet on purpose: missing optional files are a valid state.
 */
export function ConfigFilesDisclosure({ files }: { files: readonly ConfigFileReport[] }) {
  const [open, setOpen] = useState(false);
  if (files.length === 0) return null;
  return (
    <div className="mt-8">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls="config-files-list"
        className="flex items-center gap-2 text-sm font-medium text-text-muted transition-colors hover:text-text-secondary"
      >
        <ChevronRight className={cn('size-4 transition-transform', open && 'rotate-90')} />
        Configuration files
      </button>
      {open && (
        <ul
          id="config-files-list"
          className="mt-2 flex flex-col gap-2 rounded-2xl border border-border bg-surface px-5 py-4 text-sm leading-relaxed shadow-[var(--sh-1)]"
        >
          {files.map((f) => (
            <ConfigFileRow key={f.file} file={f} />
          ))}
        </ul>
      )}
    </div>
  );
}
