/**
 * What the crew knows about tests: which files are tests, which tests belong to a source file, and
 * whether a change to a test file takes anything away from it. All of it is plain text analysis.
 */
import { posix } from "node:path";

/** Folders (matched against any path segment) that hold tests. */
export const TEST_DIRS = [
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "spec",
  "e2e",
  "testFixtures",
  "androidTest",
  "integrationTest",
];

const TEST_NAMES = [
  /[._-](test|spec)\.[^.]+$/i, // foo.test.ts, foo.spec.js, foo_test.py
  /^test_.*\.py$/,
  /^conftest\.py$/,
  /(Test|Tests|TestCase|IT)\.java$/,
];

/** Folders that configure CI and are never touched, unless the config says otherwise. */
export const CI_DIRS = ["ci", ".ci", ".github", ".gitlab", ".circleci", ".buildkite"];

/** Test sources a fix may add to. Build and test-runner settings are not among them. */
const CODE = /\.(java|py|[cm]?[jt]sx?)$/;

/** Files that configure the build, the analysis or CI. The crew never edits them. */
const PROTECTED_NAMES = [
  /^pom\.xml$/i,
  /\.gradle(\.kts)?$/i,
  /^package(-lock)?\.json$/i,
  /^sonar-project\.properties$/i,
  /^\.sonar/i,
  /^jenkinsfile$/i,
  /^\.gitlab-ci\.yml$/i,
  /^azure-pipelines\.ya?ml$/i,
];

const inDirs = (file: string, dirs: string[]) => {
  const wanted = new Set(dirs.map((dir) => dir.toLowerCase()));
  return file.split("/").slice(0, -1).some((part) => wanted.has(part.toLowerCase()));
};

export function isTestPath(file: string): boolean {
  return inDirs(file, TEST_DIRS) || TEST_NAMES.some((pattern) => pattern.test(posix.basename(file)));
}

export function isProtectedPath(file: string, ciDirs: string[]): boolean {
  return inDirs(file, ciDirs) || PROTECTED_NAMES.some((pattern) => pattern.test(posix.basename(file)));
}

export const isTestSource = (file: string) => CODE.test(file) && isTestPath(file);

const stemOf = (file: string) => posix.basename(file).replace(/\.[^.]+$/, "");

/** The part of a test file's name that names what it tests. */
function subjectOf(file: string): string {
  return stemOf(file)
    .replace(/[._-](test|spec)$/i, "")
    .replace(/^test_/, "")
    .replace(/(TestCase|Tests|Test|IT)$/, "")
    .replace(/^Test(?=[A-Z])/, "");
}

/**
 * The test files that belong to `file`, by name. `FooBarTest` belongs to `Foo` only while there is
 * no `FooBar` source file for it to belong to.
 */
export function testsByName(files: string[], file: string): string[] {
  if (isTestSource(file)) return [file];
  const stem = stemOf(file);
  const sources = new Set(files.filter((other) => CODE.test(other) && !isTestPath(other)).map(stemOf));
  const owner = (name: string) => {
    if (sources.has(name)) return name;
    let best: string | undefined;
    for (const source of sources) {
      // Only a whole word of the name counts: "Foo" owns "FooCopy", not "Football".
      if (name.startsWith(source) && /^[A-Z_0-9]/.test(name.slice(source.length))) {
        if (!best || source.length > best.length) best = source;
      }
    }
    return best;
  };
  return files.filter((other) => isTestSource(other) && owner(subjectOf(other)) === stem);
}

/** The related tests: by name, otherwise the test files that mention the Java class. */
export function relatedTests(files: string[], file: string, read: (file: string) => string): string[] {
  const named = testsByName(files, file);
  if (named.length || !file.endsWith(".java")) return named;
  const mention = new RegExp(`\\b${stemOf(file).replace(/[^\w$]/g, "")}\\b`);
  return files
    .filter((other) => other.endsWith(".java") && /(Test|Tests|TestCase|IT)$/.test(stemOf(other)))
    .filter((other) => mention.test(read(other)))
    .slice(0, 20);
}

/**
 * What `{tests}` in the check command is replaced with: class names for Java (comma separated),
 * paths otherwise. Names come from the repository and end up in a shell command, so anything but
 * plain characters is left out.
 */
export function testSelector(tests: string[], sourceFile: string): string {
  const java = sourceFile.endsWith(".java");
  const names = tests
    .filter((test) => (java ? test.endsWith(".java") : true))
    .map((test) => (java ? stemOf(test) : test))
    .filter((name) => /^[\w./-]+$/.test(name) && !name.startsWith("-"));
  // Nothing related: run everything. Surefire needs a pattern for that, pytest and node need none.
  if (!names.length) return java ? "*" : "";
  return [...new Set(names)].sort((a, b) => a.localeCompare(b)).join(java ? "," : " ");
}

/** The text without comments, so that commenting a test out counts as removing it. */
export function withoutComments(text: string, file: string): string {
  const hash = file.endsWith(".py");
  const pattern = hash
    ? /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#[^\n]*/g
    : /("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  return text.replace(pattern, (_match, string: string | undefined) => string ?? "");
}

const significantLines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** Every assertion with its arguments, however many lines it spans, whitespace ignored. */
export function assertions(code: string): string[] {
  const found: string[] = [];
  const call = /\b(assert\w*|expect|verify\w*|fail)\s*\(/g;
  for (let match = call.exec(code); match; match = call.exec(code)) {
    let depth = 0;
    let quote = "";
    let end = match.index + match[0].length - 1;
    for (; end < code.length; end++) {
      const char = code[end] as string;
      if (quote) {
        if (char === "\\") end++;
        else if (char === quote) quote = "";
      } else if (char === '"' || char === "'" || char === "`") quote = char;
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) break;
    }
    // Include what follows on the same line: `expect(x).toBe(1)`.
    const rest = code.slice(end + 1).split("\n")[0] ?? "";
    found.push(`${code.slice(match.index, end + 1)}${rest}`.replace(/\s+/g, ""));
  }
  // Python's assert statement.
  for (const line of code.split("\n")) {
    if (/^\s*assert\s+[^(\s]|^\s*assert\s+\(.*\)\s*\S/.test(line)) found.push(line.replace(/\s+/g, ""));
  }
  return found;
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const SKIPS = /@Disabled|@Ignore\b|\.skip\b|\.todo\b|\bx(it|describe)\s*\(|@(pytest\.mark|unittest)\.(skip|xfail)|\bpytest\.(skip|xfail)\s*\(|\bassume(True|False|That)?\s*\(/g;
const DECLARATIONS = /@(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b|^\s*(async\s+)?def\s+test_|^\s*(it|test)\s*\(/gm;
const EARLY_RETURNS = /^\s*return\s*(None)?\s*;?\s*$/gm;

/**
 * Why a change to an existing test file is refused, or undefined. Unless the test file itself is
 * what the issue is about (`mayRewrite`), its lines may only be added to.
 */
export function weakenedTest(file: string, before: string, after: string, mayRewrite: boolean): string | undefined {
  const [old, now] = [withoutComments(before, file), withoutComments(after, file)];
  if (count(now, SKIPS) > count(old, SKIPS)) return `${file}: disables or skips a test`;
  if (count(now, EARLY_RETURNS) > count(old, EARLY_RETURNS)) return `${file}: returns early from a test`;
  if (count(now, DECLARATIONS) < count(old, DECLARATIONS)) return `${file}: removes a test`;
  const remaining = assertions(now);
  for (const assertion of assertions(old)) {
    const at = remaining.indexOf(assertion);
    if (at === -1) return `${file}: deletes or changes an assertion`;
    remaining.splice(at, 1);
  }
  if (!mayRewrite) {
    const lines = significantLines(now);
    let at = 0;
    for (const line of significantLines(old)) {
      at = lines.indexOf(line, at) + 1;
      if (at === 0) return `${file}: changes existing test code`;
    }
  }
  return undefined;
}
