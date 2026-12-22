/** The policy table and the guards around test code. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, DEFAULT_POLICY, type Authority, type Investigation, type Limits, type Subject } from "../src/policy.ts";
import { isProtectedPath, isTestPath, relatedTests, testSelector, weakenedTest } from "../src/testing.ts";

const limits: Limits = { policy: { ...DEFAULT_POLICY }, minConfidence: 0.7, autoMaxLines: 10, maxChangedLines: 30 };
const sure: Investigation = {
  actionable: true, testable: true, confidence: 0.95, risk: "low", estimatedLines: 1, plan: "p", reason: "r",
};
const issue = (type: Subject["type"], severity: string, inTest = false): Subject => ({ type, severity, test: inTest });

test("policy levels follow issue type, severity and where the code is", () => {
  const cases: [Subject, Authority][] = [
    [issue("CODE_SMELL", "MINOR"), "auto"],
    [issue("CODE_SMELL", "INFO"), "auto"],
    [issue("CODE_SMELL", "MAJOR"), "verified"],
    [issue("CODE_SMELL", "CRITICAL"), "approval"],
    [issue("CODE_SMELL", "MINOR", true), "verified"],
    [issue("BUG", "MINOR"), "verified"],
    [issue("BUG", "MAJOR"), "verified"],
    [issue("BUG", "CRITICAL"), "approval"],
    [issue("BUG", "BLOCKER"), "approval"],
    [issue("VULNERABILITY", "MINOR"), "approval"],
    [issue("VULNERABILITY", "BLOCKER", true), "approval"],
    [issue("SECURITY_HOTSPOT", "LOW"), "recommend"],
  ];
  for (const [subject, expected] of cases) {
    assert.equal(decide(subject, sure, limits).authority, expected, JSON.stringify(subject));
  }
  assert.equal(decide(issue("BUG", "MAJOR"), sure, limits).testRequired, true);
  assert.equal(decide(issue("BUG", "BLOCKER"), sure, limits).testRequired, true);
  assert.equal(decide(issue("CODE_SMELL", "MAJOR"), sure, limits).testRequired, false);
});

test("a false positive or low confidence is declined", () => {
  const smell = issue("CODE_SMELL", "MINOR");
  assert.equal(decide(smell, { ...sure, actionable: false }, limits).authority, "decline");
  assert.equal(decide(smell, { ...sure, confidence: 0.4 }, limits).authority, "decline");
  assert.match(decide(smell, { ...sure, actionable: false }, limits).why.join(), /false positive/);
  // A hotspot stays a recommendation: it is never edited either way.
  assert.equal(decide(issue("SECURITY_HOTSPOT", "HIGH"), { ...sure, actionable: false }, limits).authority, "recommend");
});

test("the investigation and the size of the change only ever lower authority", () => {
  const smell = issue("CODE_SMELL", "MINOR");
  assert.equal(decide(smell, { ...sure, risk: "medium" }, limits).authority, "verified");
  assert.equal(decide(smell, { ...sure, risk: "high" }, limits).authority, "approval");
  assert.equal(decide(smell, sure, limits, 11).authority, "verified");
  assert.equal(decide(smell, { ...sure, estimatedLines: 200 }, limits).authority, "recommend");
  const bug = decide(issue("BUG", "MAJOR"), { ...sure, testable: false }, limits);
  assert.deepEqual([bug.authority, bug.testRequired], ["approval", false]);
  assert.equal(decide(issue("VULNERABILITY", "MINOR"), { ...sure, confidence: 1 }, limits, 1).authority, "approval");
});

test("tests are found by name, and by mention when no name matches", () => {
  const files = [
    "src/main/java/a/File.java", "src/main/java/a/FileUtils.java", "src/main/java/a/Lonely.java",
    "src/test/java/a/FileTest.java", "src/test/java/a/FileUtilsTest.java", "src/test/java/a/FileUtilsCopyTest.java",
    "src/test/java/a/OtherTest.java", "pkg/mod.py", "tests/test_mod.py",
  ];
  const read = (file: string) => (file.endsWith("OtherTest.java") ? "new Lonely();" : "");
  assert.deepEqual(relatedTests(files, "src/main/java/a/File.java", read), ["src/test/java/a/FileTest.java"]);
  const utils = relatedTests(files, "src/main/java/a/FileUtils.java", read);
  assert.equal(testSelector(utils, "a/FileUtils.java"), "FileUtilsCopyTest,FileUtilsTest");
  assert.deepEqual(relatedTests(files, "src/main/java/a/Lonely.java", read), ["src/test/java/a/OtherTest.java"]);
  assert.deepEqual(relatedTests(files, "pkg/mod.py", read), ["tests/test_mod.py"]);
  assert.equal(testSelector([], "a/X.java"), "*");
  assert.equal(testSelector(["tests/$(evil).py", "tests/test_ok.py"], "pkg/mod.py"), "tests/test_ok.py");
});

test("test and build files are recognised", () => {
  for (const file of ["pkg/test_models.py", "a/FooTest.java", "a/__tests__/x.ts", "src/test/resources/a.txt"]) {
    assert.equal(isTestPath(file), true, file);
  }
  for (const file of ["src/testing_tools.py", "src/Contest.java", "src/latest.ts"]) assert.equal(isTestPath(file), false, file);
  for (const file of ["pom.xml", "a/build.gradle", "sonar-project.properties", ".github/workflows/x.yml", "ci/x.py"]) {
    assert.equal(isProtectedPath(file, ["ci", ".github"]), true, file);
  }
});

test("deleting or weakening a test or assertion is rejected", () => {
  const before = [
    "class ATest {",
    "  @Test",
    "  void adds() {",
    "    assertEquals(2,",
    '        add(1, 1), "a // b");',
    "  }",
    "}",
    "",
  ].join("\n");
  const check = (after: string, mayRewrite = false) => weakenedTest("ATest.java", before, after, mayRewrite);
  const added = before.replace(/}\n$/, "  @Test\n  void zero() {\n    assertEquals(0, add(0, 0));\n  }\n}\n");
  assert.equal(check(added), undefined);
  assert.equal(check(added, true), undefined);
  assert.match(check(before.replace("assertEquals(2,", "assertEquals(3,"), true)!, /assertion/);
  assert.match(check(before.replace('add(1, 1), "a // b");', "2);"), true)!, /assertion/);
  assert.match(check(before.replace("  @Test\n", "  @Disabled\n  @Test\n"))!, /disables or skips/);
  assert.match(check(before.replace("  @Test\n", ""), true)!, /removes a test/);
  assert.match(check(before.replace("  @Test\n", "  /*\n  @Test\n").replace("  }\n}", "  }\n  */\n}"))!, /removes a test/);
  assert.match(check(before.replace("void adds() {\n", "void adds() {\n    return;\n"))!, /returns early/);
  assert.match(check(before.replace("void adds()", "void renamed()"))!, /changes existing test code/);
  assert.equal(check(before.replace("void adds()", "void renamed()"), true), undefined);
  assert.match(weakenedTest("test_a.py", "def test_a():\n    assert f() == 1\n", "def test_a():\n    assert True\n", true)!, /assertion/);
});
