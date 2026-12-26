// Does a background command end by itself, or run until someone stops it (a server, a watcher)? Read from how the
// command is built, not from words in it: `npm run dev` serves, `npm run build:server` and `vite build` finish.

import { programName, simpleCommands } from "./commandLine.ts";

export type CommandLifetime = "endless" | "finite" | "unknown";

const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);
const SHELLS: ReadonlySet<string> = new Set(["cmd", "pwsh", "powershell", "bash", "sh", "zsh"]);
const SERVING_WORD = /^(?:dev|develop|start|serve|server|preview|storybook)$/;
const FINITE_WORD = /^(?:build|compile|bundle|test|tests|check|lint|format|typecheck|install|ci|clean|stop|export|migrate|seed|e2e)$/;
/** Programs that only ever serve or watch. */
const SERVERS: ReadonlySet<string> = new Set([
  "nodemon", "uvicorn", "gunicorn", "hypercorn", "daphne", "waitress-serve", "http-server", "http.server", "live-server", "serve",
  "browser-sync", "webpack-dev-server", "tensorboard", "tensorboard.main", "redis-server", "mongod", "ngrok", "jupyter-lab", "jupyter-notebook",
]);
/** Programs whose first word decides; no first word means the default action listed first. */
const SERVING_COMMANDS: Readonly<Record<string, RegExp>> = {
  vite: /^(?:|dev|serve|preview)$/,
  next: /^(?:dev|start)$/,
  nuxt: /^(?:dev|preview|start)$/,
  astro: /^(?:dev|preview)$/,
  ng: /^serve$/,
  "vue-cli-service": /^serve$/,
  "react-scripts": /^start$/,
  webpack: /^serve$/,
  gatsby: /^(?:develop|serve)$/,
  vitepress: /^(?:dev|preview|serve)$/,
  storybook: /^dev$/,
  hugo: /^server?$/,
  mkdocs: /^serve$/,
  flask: /^run$/,
  streamlit: /^run$/,
  jupyter: /^(?:lab|notebook|server)$/,
  "django-admin": /^runserver$/,
  rails: /^(?:s|server)$/,
  dotnet: /^watch$/,
  cargo: /^watch$/,
  ollama: /^serve$/,
  caddy: /^run$/,
  "docker-compose": /^up$/,
};
const FINITE_PROGRAMS: ReadonlySet<string> = new Set([
  "vite", "next", "nuxt", "astro", "webpack", "rollup", "esbuild", "tsc", "cargo", "dotnet", "go", "make", "cmake", "ninja", "msbuild",
  "pytest", "jest", "vitest", "gradle", "gradlew", "mvn", "git", "pip", "curl", "ffmpeg", "blender", "tar", "7z", "robocopy",
]);

const isFlag = (word: string): boolean => word.startsWith("-");
const has = (words: string[], ...flags: string[]): boolean => words.some((word) => flags.includes(word));

function packageScript(words: string[]): CommandLifetime {
  const run = words.findIndex((word) => word === "run" || word === "run-script");
  const script = words.slice(run + 1).find((word) => !isFlag(word)) ?? "";
  const parts = script.toLowerCase().split(/[:._-]/);
  if (parts.includes("watch")) return "endless";
  if (parts.some((part) => FINITE_WORD.test(part))) return "finite";
  return parts.some((part) => SERVING_WORD.test(part)) ? "endless" : "unknown";
}

/** Drops what only launches another program: environment assignments, npx, uv run, cross-env. */
function unwrap(words: string[]): string[] {
  let rest = words;
  for (;;) {
    const program = programName(rest[0] ?? "");
    if (/^\w+=/.test(rest[0] ?? "") || ["npx", "bunx", "uvx", "cross-env", "nohup", "sudo", "call", "time"].includes(program)) rest = rest.slice(1);
    else if (["uv", "poetry", "pipenv", "pdm"].includes(program) && rest[1] === "run") rest = rest.slice(2);
    else if (["pnpm", "yarn"].includes(program) && (rest[1] === "dlx" || rest[1] === "exec")) rest = rest.slice(2);
    else if (isFlag(rest[0] ?? "")) rest = rest.slice(/^--(?:with|python|package|from|extra|group)$/.test(rest[0]) ? 2 : 1);
    else return rest;
  }
}

function lifetimeOf(words: string[]): CommandLifetime {
  const [head = "", ...args] = unwrap(words);
  const program = programName(head);
  const first = isFlag(args[0] ?? "") ? "" : (args[0] ?? "").toLowerCase();
  if (SHELLS.has(program)) {
    const at = args.findIndex((arg) => /^(?:-c|-command|\/c)$/i.test(arg));
    return at < 0 ? "unknown" : commandLifetime(args.slice(at + 1).join(" "));
  }
  if (args.some((arg) => /^--watch(?:All)?(?:=true)?$/.test(arg))) return "endless";
  if (SERVERS.has(program)) return "endless";
  if (PACKAGE_RUNNERS.has(program)) return packageScript(args);
  if (/^python[\d.]*$|^py$/.test(program)) {
    const at = args.indexOf("-m");
    if (at >= 0) return lifetimeOf(args.slice(at + 1));
    return has(args, "runserver") ? "endless" : "unknown";
  }
  if (program === "tail") return args.some((arg) => /^-\w*[fF]|^--follow/.test(arg)) ? "endless" : "finite";
  if (["get-content", "gc", "cat"].includes(program)) return args.some((arg) => /^-wait$/i.test(arg)) ? "endless" : "finite";
  if (program === "tsc") return has(args, "-w") ? "endless" : "finite";
  if (program === "php") return has(args, "-S") || has(args, "serve") ? "endless" : "unknown";
  if (["docker", "kubectl", "podman"].includes(program)) {
    if (first === "logs") return has(args, "-f", "--follow") ? "endless" : "finite";
    if (first === "port-forward" || first === "proxy") return "endless";
    if (first === "build") return "finite";
    return first === "compose" && has(args, "up") && !has(args, "-d", "--detach", "--wait", "--abort-on-container-exit") ? "endless" : "unknown";
  }
  if (program === "docker-compose" && has(args, "-d", "--detach")) return "finite";
  if (SERVING_COMMANDS[program]?.test(first)) return "endless";
  return FINITE_PROGRAMS.has(program) ? "finite" : "unknown";
}

/** One endless part makes the whole line endless (`npm run build && npm start`). */
export function commandLifetime(line: string): CommandLifetime {
  const parts = simpleCommands(line).map(lifetimeOf);
  if (parts.includes("endless")) return "endless";
  return parts.length > 0 && parts.every((part) => part === "finite") ? "finite" : "unknown";
}

/** The beginning of a job's log says it is serving an address. */
export function logShowsServer(text: string): boolean {
  return text.split("\n").some(
    (line) =>
      /https?:\/\/|localhost|127\.0\.0\.1|0\.0\.0\.0|\bport\b/i.test(line) &&
      /\b(?:listening|serving|running (?:on|at)|started|ready|available|local:|network:)/i.test(line),
  );
}
