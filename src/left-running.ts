/**
 * Which jobs a halt leaves running, decided from the program each process of the job's tree runs (the basename of its
 * executable, with its subcommand where that matters), never from text elsewhere on a command line: a shell is looked
 * through its children. No load-time side effects.
 */
import { onlyCompiles } from "./xcodebuild.js";

/** Programs whose work runs in a service outside the job's tree, so freezing the client does not stop it. */
const SERVICE_TOOLS = new Set(["xcodebuild", "simctl", "docker", "docker-compose", "podman", "podman-compose"]);
/**
 * The executable's directory (an app bundle's may hold spaces), its basename, and the rest of the command line. The
 * directory never runs past a space that follows a file in a `bin` or `Contents/MacOS` folder: that file is the
 * executable, and a later `.app/Contents/` path is one of its arguments.
 * The space is matched before the lookbehind, which would otherwise run at every character of a long argument.
 */
const PROGRAM = /^(?:\/(?:(?! [-/])(?! (?<=\/(?:s?bin|Contents\/MacOS)\/[^ /]+ )).)*\.app\/Contents\/)?(?:[^ ]*\/)?([^ /]+)(?: +(.*))?$/;
/** `ssh ... git-upload-pack '<repo>'`: the far end of a fetch, which changes nothing there. */
const FETCH = /\sgit-upload-pack\s+('[^']*'|[^\s;&|]+)\s*$/;
/** Options of `git`, `gh` and `xcrun` whose value is the next word. */
const TAKES_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "-R", "--repo", "-sdk", "--sdk", "--toolchain"]);

/** The words of `args` that are neither options, their values, nor paths: a command's subcommands. */
function subcommands(args: string[]): string[] {
  return args.filter((word, i) => word !== "" && !word.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? "") && !word.includes("/"));
}

/** A process's program (the basename of its executable) and argument words, an empty argument (two spaces in `ps`) as `""`. `xcrun` is read as the tool it runs. */
export function programOf(command: string): { name: string; args: string[] } {
  const found = PROGRAM.exec(command);
  const name = found?.[1] ?? "";
  const args = found?.[2]?.split(/\s/) ?? [];
  const at = name === "xcrun" ? args.findIndex((word, i) => !word.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? "")) : -1;
  return at < 0 ? { name, args } : programOf(args.slice(at).join(" "));
}

/** Why one process keeps its whole job running: the tool's name, `"fetch"` for an ssh that only fetches, or `undefined`. */
function toolOf(command: string): { why: string; service: boolean } | "fetch" | undefined {
  const { name, args } = programOf(command);
  // A build's compilers are all in its own tree, so a freeze stops them; any other `xcodebuild` is a service's client.
  if (SERVICE_TOOLS.has(name) && !(name === "xcodebuild" && onlyCompiles(args))) return { why: name, service: true };
  const [verb, object] = subcommands(args);
  if (name === "git-receive-pack") return { why: name, service: false };
  if (name === "git" && (verb === "push" || verb === "receive-pack")) return { why: `git ${verb}`, service: false };
  if (name === "gh" && verb === "pr" && object === "merge") return { why: "gh pr merge", service: false };
  if (name === "ssh" || name === "ssh:") return FETCH.test(command) ? "fetch" : { why: "ssh", service: false };
  return undefined;
}

/** What the commands of one job's tree say: the tool that keeps it running, whether it is only fetching over ssh, or neither. */
export function leftRunning(commands: string[]): { tool?: { why: string; service: boolean }; fetching: boolean } {
  let fetching = false;
  for (const command of commands) {
    const tool = toolOf(command);
    if (tool === "fetch") fetching = true;
    else if (tool) return { tool, fetching };
  }
  return { fetching };
}
