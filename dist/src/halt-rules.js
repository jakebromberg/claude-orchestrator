/** The owner's `<lease dir>/halt-rules.json`: what a halt also leaves running, and what else it freezes. No load-time side effects. */
import { join } from "node:path";
import { readOwnFile } from "./lease-dir.js";
export const HALT_RULES_FILE = "halt-rules.json";
/**
 * The rules in `dir`: `{ "leave": [regex], "freeze": [regex] }`, both optional, in a file this user owns (`readOwnFile`'s rule, so a
 * symlink is refused). Nothing here throws: a file or an entry that cannot be used is reported in `problems` and ignored.
 */
export function readHaltRules(dir) {
    const rules = { leave: [], freeze: [], problems: [] };
    const ignore = (what) => void rules.problems.push(`ignoring ${what} in ${join(dir, HALT_RULES_FILE)}`);
    let body;
    try {
        const own = readOwnFile(join(dir, HALT_RULES_FILE));
        if (!own)
            throw new Error("it is not a regular file you own");
        body = JSON.parse(own.text);
        if (typeof body !== "object" || body === null || Array.isArray(body))
            throw new Error("it is not an object");
    }
    catch (err) {
        if (err.code !== "ENOENT")
            ignore(`everything (${err.message})`);
        return rules;
    }
    for (const list of ["leave", "freeze"]) {
        const entries = body[list];
        if (entries === undefined)
            continue;
        if (!Array.isArray(entries)) {
            ignore(`"${list}", which is not a list,`);
            continue;
        }
        for (const entry of entries) {
            try {
                // A pattern that matches the empty string matches everything, which no one means.
                if (typeof entry !== "string" || entry === "")
                    throw new Error("not a non-empty string");
                const pattern = new RegExp(entry);
                if (pattern.test(""))
                    throw new Error("it matches the empty string");
                rules[list].push(pattern);
            }
            catch (err) {
                ignore(`${JSON.stringify(entry)} of "${list}" (${err.message})`);
            }
        }
    }
    return rules;
}
//# sourceMappingURL=halt-rules.js.map