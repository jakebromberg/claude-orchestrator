/** The owner's `<lease dir>/halt-rules.json`: what a halt also leaves running, and what else it freezes. No load-time side effects. */

export const HALT_RULES_FILE = "halt-rules.json";

export interface HaltRules {
  /** A job whose label or command matches one of these is left running. */
  leave: RegExp[];
  /** The group of the user's own process whose command line matches one of these is frozen with the jobs. */
  freeze: RegExp[];
  /** What was ignored, and why. */
  problems: string[];
}

export function readHaltRules(_dir: string): HaltRules {
  throw new Error("not implemented");
}
