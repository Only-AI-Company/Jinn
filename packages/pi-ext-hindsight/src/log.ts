/** One prefix for everything this package writes to the log, so its lines can be found and told apart. */
export const LOG_PREFIX = "[Jinn Hindsight]";

/** Reports what went wrong on this package's own side of things. The conversation is never made to fail for it. */
export function logWarning(message: string): void {
  console.warn(`${LOG_PREFIX} ${message}`);
}
