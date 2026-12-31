/**
 * How `xcodebuild`'s argument words are read, shared by the lease hook (is this a test run?) and `halt` (does this only
 * compile?). No load-time side effects.
 */
/** Whether a word of `args` that no option takes as its value is `test` or `test-without-building`. */
export declare function hasTestAction(args: readonly string[]): boolean;
/**
 * Whether an `xcodebuild` with the argument words `args` only compiles or prints information: every action is one of
 * `COMPILE_ACTIONS` (none means `build`) and every option is known. `args` may be a `ps` command line split at spaces,
 * which has lost its quotes, so the words after a value, a setting or `-version` are read as the rest of it (a scheme or a
 * destination may hold spaces) up to the next option or compile action; `test`, `install` and the like are never read so.
 * Anything that cannot be classified is false.
 */
export declare function onlyCompiles(args: readonly string[]): boolean;
