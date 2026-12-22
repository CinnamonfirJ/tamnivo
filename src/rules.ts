/**
 * Default allow-list: rules whose fix is local and does not change behaviour. Only MINOR and
 * INFO code smells are ever considered, whatever this list says.
 */
export type Language = "java" | "typescript" | "javascript" | "python";

export const DEFAULT_RULES: Record<Language, string[]> = {
  java: [
    "java:S1116", // empty statement
    "java:S1124", // modifier order
    "java:S1128", // unused import
    "java:S1155", // use isEmpty()
    "java:S1197", // array designator on the type
    "java:S1488", // local variable returned immediately
    "java:S1611", // parentheses around a single lambda parameter
    "java:S2293", // diamond operator
  ],
  typescript: [
    "typescript:S1116", // empty statement
    "typescript:S1128", // unused import
    "typescript:S3353", // use const
    "typescript:S3498", // object literal shorthand
    "typescript:S3863", // duplicate import
    "typescript:S4325", // unnecessary type assertion
  ],
  javascript: [
    "javascript:S1116", // empty statement
    "javascript:S1128", // unused import
    "javascript:S3353", // use const
    "javascript:S3498", // object literal shorthand
    "javascript:S3863", // duplicate import
  ],
  python: [
    "python:S1128", // unused import
    "python:S1131", // trailing whitespace
    "python:S113", // newline at end of file
    "python:S1721", // redundant parentheses
    "python:S5713", // redundant exception class in except
  ],
};

/** Folders (matched against any path segment) that hold tests or CI and are never touched. */
export const DEFAULT_EXCLUDE_DIRS = [
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "spec",
  "e2e",
  "testFixtures",
  "androidTest",
  "integrationTest",
  "ci",
  ".ci",
  ".github",
  ".gitlab",
  ".circleci",
  ".buildkite",
];
