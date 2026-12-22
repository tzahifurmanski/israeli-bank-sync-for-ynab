/**
 * The ONE reader of `YNAB_BUDGET_ID`. Every YNAB call in the web app (sync worker spec,
 * import route, accounts route) takes its budget from here, so a configured budget is the
 * same one for reading and writing. Read at CALL time; trimmed; blank or unset is
 * `last-used` — `??` alone would let an empty string through and build a `/budgets//…` URL.
 */
export function getBudgetId(): string {
  const configured = process.env.YNAB_BUDGET_ID?.trim();
  if (!configured) return 'last-used';
  return configured;
}

/** False when the app falls back to the budget YNAB calls last used, which can change by itself. */
export function isBudgetIdConfigured(): boolean {
  return Boolean(process.env.YNAB_BUDGET_ID?.trim());
}
