export declare const HALT_RULES_FILE = "halt-rules.json";
export interface HaltRules {
    /** A job whose label or command matches one of these is left running. */
    leave: RegExp[];
    /** The group of the user's own process whose command line matches one of these is frozen with the jobs. */
    freeze: RegExp[];
    /** What was ignored, and why. */
    problems: string[];
}
/**
 * The rules in `dir`: `{ "leave": [regex], "freeze": [regex] }`, both optional, in a file this user owns (`readOwnFile`'s rule, so a
 * symlink is refused). Nothing here throws: a file or an entry that cannot be used is reported in `problems` and ignored.
 */
export declare function readHaltRules(dir: string): HaltRules;
