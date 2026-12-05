/// <reference types="node" />
/**
 * Commit messages. `bun scripts/check-commits.ts <base>` judges every non-merge commit in
 * `<base>..HEAD` (CI's `commits` job passes the pull request's base); `--message <file>` judges one
 * message before it is committed (the `commit-msg` hook in `.vite-hooks/`):
 *
 * - `type(scope): subject` with a Conventional Commits type; the scope is optional, `!` marks a
 *   breaking change;
 * - At most 72 characters, no trailing period;
 * - English: no CJK, kana or hangul anywhere in the message.
 *
 * Dependabot writes its own subjects and is exempt from the length and case of its text, not from
 * the type prefix.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "chore",
  "ci",
  "build",
  "revert",
];
const SUBJECT = new RegExp(`^(?:${TYPES.join("|")})(?:\\([A-Za-z0-9.,/_-]+\\))?!?: \\S.*$`);
const NON_ENGLISH = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const MAX_SUBJECT = 72;

export type Commit = { readonly sha: string; readonly author: string; readonly message: string };

/** The findings for one commit; empty when it conforms. */
export const commitFindings = (commit: Commit): string[] => {
  const [subject = ""] = commit.message.split("\n");
  const bot = commit.author.startsWith("dependabot");
  const findings: string[] = [];
  if (!SUBJECT.test(subject)) {
    findings.push(`subject is not \`type(scope): subject\` with a type of ${TYPES.join(", ")}`);
  }
  if (!bot && subject.length > MAX_SUBJECT) {
    findings.push(
      `subject is ${String(subject.length)} characters; the limit is ${String(MAX_SUBJECT)}`,
    );
  }
  if (!bot && subject.endsWith(".")) {
    findings.push("subject ends with a period");
  }
  if (NON_ENGLISH.test(commit.message)) {
    findings.push("message is not English");
  }
  return findings.map((finding) => `${commit.sha.slice(0, 8)} "${subject}": ${finding}`);
};

const commitsSince = (base: string): Commit[] =>
  execFileSync("git", ["log", "--no-merges", "--format=%H%x1f%an%x1f%B%x1e", `${base}..HEAD`], {
    encoding: "utf8",
  })
    .split("\u001E")
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record !== "")
    .map((record) => {
      const [sha = "", author = "", message = ""] = record.split("\u001F");
      return { sha, author, message };
    });

/** The message git will commit: comment lines and everything below the scissors line dropped. */
export const draftMessage = (text: string): string => {
  const [body = ""] = text.split(/^# -+ >8 -+$/m);
  return body
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [first, second] = args;
  if (first === undefined || (first === "--message" && second === undefined)) {
    throw new Error("usage: bun scripts/check-commits.ts <base> | --message <file>");
  }
  const commits =
    first === "--message" && second !== undefined
      ? [{ sha: "(draft)", author: "", message: draftMessage(readFileSync(second, "utf8")) }]
      : commitsSince(first);
  const findings = commits
    .filter((commit) => !/^(?:Merge|Revert|fixup!|squash!) /.test(commit.message))
    .flatMap((commit) => commitFindings(commit));
  for (const finding of findings) {
    console.error(finding);
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else if (first !== "--message") {
    console.log("commits: ok");
  }
}
