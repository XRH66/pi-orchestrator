// Reads shell command lines: which commands they consist of, and whether they only look at things.

/** Splits a command line into its simple commands, each a list of words; quotes keep words together. */
export function simpleCommands(line: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let quote = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) commands.at(-1)!.push(word);
    word = "";
    inWord = false;
  };
  for (const char of line) {
    if (quote !== "") {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/[;&|\n]/.test(char)) {
      endWord();
      if (commands.at(-1)!.length > 0) commands.push([]);
    } else if (/\s/.test(char)) endWord();
    else {
      word += char;
      inWord = true;
    }
  }
  endWord();
  return commands.filter((words) => words.length > 0);
}

export const programName = (word: string): string => (word.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");

/** Programs that cannot change anything, whatever their arguments. */
const LOOKERS: ReadonlySet<string> = new Set([
  "cat", "ls", "dir", "head", "tail", "nl", "wc", "grep", "egrep", "rg", "cut", "tr", "jq", "diff", "cmp", "stat", "du",
  "cd", "pwd", "echo", "printf", "true", "test", "sleep", "which", "where", "type",
  "get-content", "get-childitem", "select-string", "measure-object", "test-path",
]);
const GIT_LOOKERS: ReadonlySet<string> = new Set(["status", "diff", "log", "show", "blame", "ls-files", "rev-parse"]);
const HARMLESS_REDIRECTS = /\d?>&\d|&?\d?>\s*\/dev\/null/g;

function looks(words: string[]): boolean {
  const [head, ...args] = words;
  const program = programName(head);
  if (program === "git") return GIT_LOOKERS.has(args[0]) && !args.some((arg) => arg.startsWith("--output"));
  if (program === "sed") return args[0] === "-n" && /^[\d,;$p\s]+$/.test(args[1] ?? "");
  if (program === "find") return !args.some((arg) => /^-(?:delete|exec|ok|fprint|fls)/.test(arg));
  return LOOKERS.has(program);
}

/** True only when every part is known to change nothing; anything unclear is false. */
export function onlyLooks(line: string): boolean {
  const rest = line.replace(HARMLESS_REDIRECTS, " ");
  if (/[>`]|\$\(|<\(/.test(rest)) return false;
  const commands = simpleCommands(rest);
  return commands.length > 0 && commands.every(looks);
}
