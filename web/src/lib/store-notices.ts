/**
 * What a review's captures must tell the person (DECISIONS #134).
 *
 * After an import or a close the routes record into two stores: the decisions ledger and the
 * learned payee aliases (DECISIONS #69). Each capture is best effort, so a failure, or a file
 * the write had to set aside, used to reach only the terminal and the log. `captureWithNotices`
 * runs one capture for a route and turns what the person must know into a `StoreNotice` for the
 * route's answer: each copy the write kept aside, named by its path from the project root, and a
 * capture that failed. A notice never carries a file's content, an error's text or an absolute
 * path. It never throws, so a capture still cannot fail the import or the close.
 */
import path from 'node:path';
import { logEvent } from '@sync/log-file';
import type { KeptListener } from '@sync/store-file';
import type { StoreName, StoreNotice } from '@sync/types';
import { getProjectRoot } from './project-root';

/**
 * `file` as a path from `root`, with forward slashes. A file that is not under the root (no
 * store is) is named by its file name alone, so an absolute path never reaches the browser.
 */
export function relativeToProjectRoot(file: string, root: string): string {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return path.basename(file);
  }
  return relative.split(path.sep).join('/');
}

/** The kept copy's path for a notice: from the project root, or its file name without one. */
function keptPathOf(file: string): string {
  try {
    return relativeToProjectRoot(file, getProjectRoot());
  } catch {
    // silent-ok: with no project folder the file name alone tells which copy it is.
    return path.basename(file);
  }
}

/** Add `notice` unless the same one is already there (two ledger captures can both fail). */
function addNotice(notices: StoreNotice[], notice: StoreNotice): void {
  const same = (n: StoreNotice) =>
    n.store === notice.store && n.kind === notice.kind && n.keptPath === notice.keptPath;
  if (!notices.some(same)) notices.push(notice);
}

/**
 * Run one best-effort capture into `store`. Each copy its write kept aside is added to
 * `notices`; a failure is logged (`failure`, with the error) and added as one
 * `capture-failed` notice for the store. Resolves with what the capture returned, or `undefined`
 * when it failed.
 */
export async function captureWithNotices<T>(
  store: StoreName,
  notices: StoreNotice[],
  failure: { msg: string; sessionId: string },
  capture: (onKept: KeptListener) => Promise<T>
): Promise<T | undefined> {
  try {
    return await capture((copy) =>
      addNotice(notices, { store, kind: copy.kind, keptPath: keptPathOf(copy.path) })
    );
  } catch (error) {
    logEvent('store.capture_failed', {
      ...failure,
      code: 'STORE_CAPTURE_FAILED',
      error,
      attrs: { store },
    });
    addNotice(notices, { store, kind: 'capture-failed' });
    return undefined;
  }
}

/** `notices` as a response field: present only when there is something to say. */
export function storeNoticesField(notices: StoreNotice[]): { storeNotices?: StoreNotice[] } {
  return notices.length > 0 ? { storeNotices: notices } : {};
}
