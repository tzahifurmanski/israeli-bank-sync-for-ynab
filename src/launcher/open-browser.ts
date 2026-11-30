/**
 * Opening the browser at the app's address, for both launchers (`scripts/app.ts`,
 * `scripts/demo.ts`). macOS uses `open`, Linux `xdg-open`; any other platform (Windows is not
 * supported) only gets the address printed. Where the opener fails (no `open`/`xdg-open` on the
 * PATH, no desktop), the launcher says so and prints the address to open by hand. The command
 * runner is injected, so this module spawns nothing itself; the command and its argv are never a
 * shell string.
 */

/** The command that opens a URL on this platform, or `null` when there is none. */
export function openerFor(platform: NodeJS.Platform): string | null {
  if (platform === 'darwin') return 'open';
  if (platform === 'linux') return 'xdg-open';
  return null;
}

export function openBrowser(
  url: string,
  tag: string,
  run: (cmd: string, args: string[]) => unknown,
  printError: (line: string) => void = (line) => console.error(line),
  platform: NodeJS.Platform = process.platform
): boolean {
  const opener = openerFor(platform);
  if (opener === null) {
    printError(`${tag} no browser opener for ${platform}; open it yourself: ${url}`);
    return false;
  }
  try {
    run(opener, [url]);
    return true;
  } catch (error) {
    printError(`${tag} could not open the browser automatically: ${String(error)}`);
    printError(`${tag} open it yourself: ${url}`);
    return false;
  }
}
