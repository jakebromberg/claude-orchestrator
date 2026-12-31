/**
 * How `xcodebuild`'s argument words are read, shared by the lease hook (is this a test run?) and `halt` (does this only
 * compile?). No load-time side effects.
 */
/** The options of `xcodebuild` that take a value in the next word, which is never the action even when it reads `test`. */
const VALUED_OPTIONS = new Set([
    "-scheme", "-project", "-workspace", "-configuration", "-target", "-testPlan", "-sdk", "-arch", "-toolchain", "-xcconfig",
    "-derivedDataPath", "-resultBundlePath", "-resultBundleVersion", "-resultStreamPath", "-xctestrun", "-testProductsPath",
    "-destination", "-destination-timeout", "-jobs", "-archivePath", "-exportPath", "-exportOptionsPlist",
    "-clonedSourcePackagesDirPath", "-packageCachePath", "-packageAuthorizationProvider", "-defaultPackageRegistryURL", "-scmProvider",
    "-authenticationKeyPath", "-authenticationKeyID", "-authenticationKeyIssuerID",
    "-enableCodeCoverage", "-enableAddressSanitizer", "-enableThreadSanitizer", "-enableUndefinedBehaviorSanitizer",
    "-only-testing", "-skip-testing", "-only-test-configuration", "-skip-test-configuration", "-test-iterations",
    "-testLanguage", "-testRegion", "-parallel-testing-enabled", "-parallel-testing-worker-count", "-maximum-parallel-testing-workers",
    "-maximum-concurrent-test-device-destinations", "-maximum-concurrent-test-simulator-destinations",
    "-find", "-find-executable", "-find-library",
]);
/** The options without a value that a build or a request for information may carry. */
const FLAGS = new Set([
    "-quiet", "-verbose", "-json", "-list", "-showBuildSettings", "-showsdks", "-showdestinations", "-showTestPlans", "-help", "-usage",
    "-checkFirstLaunchStatus", "-dry-run", "-n", "-alltargets", "-parallelizeTargets", "-allowProvisioningUpdates",
    "-allowProvisioningDeviceRegistration", "-skipMacroValidation", "-skipPackagePluginValidation", "-skipPackageSignatureValidation",
    "-skipPackageUpdates", "-disableAutomaticPackageResolution", "-onlyUsePackageVersionsFromResolvedFile",
    "-disablePackageRepositoryCache", "-skipUnavailableActions", "-hideShellScriptEnvironment", "-showBuildTimingSummary",
]);
/** Options whose value is part of the same word: a test filter, and an `-IDE...=` or `-DVT...=` user default. */
const JOINED_OPTION = /^-(?:(?:only|skip)-testing:|(?:IDE|DVT)\w*=)/;
/** A build setting, `NAME=value` or `NAME[sdk=...]=value`. */
const SETTING = /^[A-Za-z_]\w*(?:\[[^\]]*\])*=/;
/** The actions that only compile (or remove what was compiled): all their work is in `xcodebuild`'s own process tree. */
const COMPILE_ACTIONS = new Set(["build", "build-for-testing", "analyze", "archive", "clean", "docbuild"]);
const TEST_ACTIONS = new Set(["test", "test-without-building"]);
/** The other actions, which are recognized even where a word could be the rest of a value. */
const OTHER_ACTIONS = new Set([...TEST_ACTIONS, "install", "installsrc", "installhdrs", "installapi", "installloc"]);
/** Whether a word of `args` that no option takes as its value is `test` or `test-without-building`. */
export function hasTestAction(args) {
    for (let i = 0; i < args.length; i++) {
        const word = args[i];
        if (VALUED_OPTIONS.has(word))
            i++;
        else if (TEST_ACTIONS.has(word))
            return true;
    }
    return false;
}
/**
 * Whether an `xcodebuild` with the argument words `args` only compiles or prints information: every action is one of
 * `COMPILE_ACTIONS` (none means `build`) and every option is known. `args` may be a `ps` command line split at spaces,
 * which has lost its quotes, so the words after a value, a setting or `-version` are read as the rest of it (a scheme or a
 * destination may hold spaces) up to the next option or compile action; `test`, `install` and the like are never read so.
 * Anything that cannot be classified is false.
 */
export function onlyCompiles(args) {
    /** Whether a word that is no option or action may be the rest of the value before it. */
    let inValue = false;
    for (let i = 0; i < args.length; i++) {
        const word = args[i];
        if (VALUED_OPTIONS.has(word)) {
            i++;
            inValue = true;
        }
        else if (word === "-version" || JOINED_OPTION.test(word) || SETTING.test(word))
            inValue = true;
        else if (FLAGS.has(word) || COMPILE_ACTIONS.has(word))
            inValue = false;
        else if (word.startsWith("-") || OTHER_ACTIONS.has(word) || !inValue)
            return false;
    }
    return true;
}
//# sourceMappingURL=xcodebuild.js.map