/** The deployed Reliability Shell. */
export const SHELL_ORIGIN = 'https://relshell.moalaamri23.workers.dev';

/**
 * Is `origin` Reliability Shell? Production builds accept only the deployed Shell;
 * a Shell run on localhost is accepted only in dev builds (contract v1, section 4).
 */
export function isShellOrigin(origin: string, dev: boolean): boolean {
  if (origin === SHELL_ORIGIN) return true;
  return dev && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
