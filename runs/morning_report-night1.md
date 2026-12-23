# Tamnivo morning report

Status: Finished

- Started: 2026-12-22T19:10:37.636Z
- Ended: 2026-12-23T00:07:40.280Z
- Time working: 30m 1s
- Time waiting: 4h 27m 1s (90% of the run; cooldowns, CI and unreachable-provider retries)
- Time not running (killed or paused): 0s
- Quality gate before the run: OK
- Quality gate latest: OK

## Merged (1)

- `src/main/java/org/apache/commons/io/file/PathUtils.java:383` javabugs:S2259 (MAJOR BUG, verified): Fix this access that will throw a NullPointerException when executed. (https://github.com/CinnamonfirJ/commons-io/pull/2, commit a86fd0de69)
  - check command passed (tests: src/test/java/org/apache/commons/io/file/PathUtilsCleanDirectoryTest.java, src/test/java/org/apache/commons/io/file/PathUtilsContentEqualsTest.java, src/test/java/org/apache/commons/io/file/PathUtilsCopyTest.java, src/test/java/org/apache/commons/io/file/PathUtilsCountingTest.java, src/test/java/org/apache/commons/io/file/PathUtilsDeleteDirectoryTest.java, src/test/java/org/apache/commons/io/file/PathUtilsDeleteFileTest.java, src/test/java/org/apache/commons/io/file/PathUtilsDeleteTest.java, src/test/java/org/apache/commons/io/file/PathUtilsIsEmptyTest.java, src/test/java/org/apache/commons/io/file/PathUtilsTest.java, src/test/java/org/apache/commons/io/file/PathUtilsVisitorTest.java, src/test/java/org/apache/commons/io/jmh/PathUtilsContentEqualsBenchmark.java)
  - the new test fails without the fix and passes with it
  - checks succeeded: SonarCloud Code Analysis, CodeQL, sonar-gate, build (windows-latest, 25, false), build (windows-latest, 21, false), build (ubuntu-latest, 28-ea, true), build (ubuntu-latest, 8, false), build (windows-latest, 11, false), build (ubuntu-latest, 21, false), build (windows-latest, 27, false), build (ubuntu-latest, 17, false), build (windows-latest, 17, false), build (ubuntu-latest, 11, false), build (ubuntu-latest, 27, false), build (windows-latest, 28-ea, true), build (macos-latest, 17, false), build (windows-latest, 8, false), build (ubuntu-latest, 25, false), Analyze (java), dependency-review
  - quality gate OK on the pull request

## Waiting for approval (2)

- `src/test/java/org/apache/commons/io/comparator/DirectoryFileComparatorTest.java:46` java:S2699 (BLOCKER CODE_SMELL, approval): Add at least one assertion to this test case. (https://github.com/CinnamonfirJ/commons-io/pull/3, commit 6bedcef04b)
  - authority is approval: a human merges
  - check command passed (tests: src/test/java/org/apache/commons/io/comparator/DirectoryFileComparatorTest.java)
  - checks succeeded: SonarCloud Code Analysis, CodeQL, Analyze (java), build (macos-latest, 27, false), build (windows-latest, 17, false), build (ubuntu-latest, 21, false), build (windows-latest, 27, false), build (windows-latest, 21, false), build (windows-latest, 25, false), build (windows-latest, 8, false), build (ubuntu-latest, 17, false), build (ubuntu-latest, 27, false), build (windows-latest, 28-ea, true), build (ubuntu-latest, 28-ea, true), build (windows-latest, 11, false), build (ubuntu-latest, 25, false), build (ubuntu-latest, 8, false), build (ubuntu-latest, 11, false), sonar-gate, dependency-review
  - quality gate OK on the pull request
- `src/test/java/org/apache/commons/io/input/ClassLoaderObjectInputStreamTest.java:71` java:S2178 (BLOCKER CODE_SMELL, approval): Correct this "&" to "&&" and extract the right operand to a variable if it should always be evaluated. (https://github.com/CinnamonfirJ/commons-io/pull/5, commit e0bb2cadc0)
  - authority is approval: a human merges
  - check command passed (tests: src/test/java/org/apache/commons/io/input/ClassLoaderObjectInputStreamTest.java)
  - checks succeeded: SonarCloud Code Analysis, CodeQL, build (windows-latest, 28-ea, true), build (ubuntu-latest, 28-ea, true), build (ubuntu-latest, 25, false), build (ubuntu-latest, 11, false), build (ubuntu-latest, 8, false), build (windows-latest, 17, false), build (windows-latest, 21, false), build (windows-latest, 11, false), build (ubuntu-latest, 21, false), build (windows-latest, 27, false), build (ubuntu-latest, 17, false), build (windows-latest, 8, false), dependency-review, build (windows-latest, 25, false), build (ubuntu-latest, 27, false), Analyze (java), sonar-gate
  - quality gate OK on the pull request

## Rejected by verification (5)

- `src/main/java/org/apache/commons/io/input/ProxyReader.java:38` java:S2387 (BLOCKER CODE_SMELL, approval): "lock" is the name of a field in "Reader". (https://github.com/CinnamonfirJ/commons-io/pull/1, commit c7456dd132)
  - no change was made (attempt 1 failed: check dependency-review failed)
  - check command passed (tests: src/test/java/org/apache/commons/io/input/ProxyReaderTest.java)
  - attempt 1 failed: check dependency-review failed
- `src/main/java/org/apache/commons/io/output/LockableFileWriter.java:410` java:S2095 (BLOCKER BUG, approval): Use try-with-resources or close this "FileOutputStream" in a "finally" clause.
  - a test or assertion was weakened: src/test/java/org/apache/commons/io/output/LockableFileWriterTest.java: disables or skips a test
- `src/test/java/org/apache/commons/io/filefilter/AbstractFilterTest.java:35` java:S2187 (BLOCKER CODE_SMELL, approval): Add some tests to this class. (https://github.com/CinnamonfirJ/commons-io/pull/4, commit 87b1ac487a)
  - no change was made (attempt 1 failed: check build (ubuntu-latest, 28-ea, true) failed)
  - check command passed (tests: src/test/java/org/apache/commons/io/filefilter/AbstractFilterTest.java)
  - attempt 1 failed: check build (ubuntu-latest, 28-ea, true) failed
- `src/test/java/org/apache/commons/io/output/FileWriterWithEncodingTest.java:295` java:S5779 (CRITICAL BUG, approval): Don't use fail() inside a try-catch catching an AssertionError.
  - a test or assertion was weakened: src/test/java/org/apache/commons/io/output/FileWriterWithEncodingTest.java: deletes or changes an assertion
- `src/test/java/org/apache/commons/io/input/ClassLoaderObjectInputStreamTest.java:71` java:S2178 (BLOCKER CODE_SMELL, approval): Correct this "&" to "&&". (https://github.com/CinnamonfirJ/commons-io/pull/6, commit 8a17e41dc3)
  - no change was made (attempt 1 failed: check build (ubuntu-latest, 28-ea, true) failed)
  - check command passed (tests: src/test/java/org/apache/commons/io/input/ClassLoaderObjectInputStreamTest.java)
  - attempt 1 failed: check build (ubuntu-latest, 28-ea, true) failed

## Declined (12)

- `src/main/java/org/apache/commons/io/comparator/DirectoryFileComparator.java:82` java:S9354 (MAJOR BUG, decline): Subtracting numeric values in compare can overflow; use Integer.compare instead.
  - false positive
  - Investigation (confidence 0.99, risk low): getType is private and returns only TYPE_DIRECTORY (1) or TYPE_FILE (2), so the subtraction at line 82 can only yield -1, 0 or 1 and cannot overflow. No input can trigger the reported bug, so no test can reproduce it, although the comparator's ordering itself can be tested.
- `src/main/java/org/apache/commons/io/input/MessageDigestCalculatingInputStream.java:201` java:S9428 (CRITICAL BUG, decline): Make this MessageDigest a local variable.
  - false positive
  - Investigation (confidence 0.97, risk high): The digest at line 201 is per-stream state: the observer updates it across successive reads and the public getMessageDigest() returns it, so a local variable would lose the running checksum and break that API. The class is documented as not thread-safe and is already deprecated in favor of MessageDigestInputStream.
- `src/main/java/org/apache/commons/io/input/MessageDigestCalculatingInputStream.java:198` java:S4790 (CRITICAL VULNERABILITY, decline): Make sure this weak hash algorithm is not used in a sensitive context here.
  - false positive
  - Investigation (confidence 0.9, risk high): Line 198 does create an MD5 digest by default, but it is a documented compatibility default in a deprecated general-purpose checksum stream, callers can supply a stronger algorithm, and the Javadoc warns that MD5 is weak. I found no security-sensitive use of it under src/, though I can't see how downstream users apply it.
- `src/main/java/org/apache/commons/io/FileCleaningTracker.java:76` java:S2142 (MAJOR BUG, decline): Either re-interrupt this method or rethrow the "InterruptedException" that can be caught here.
  - false positive
  - Investigation (confidence 0.97, risk high): The interrupt is a deliberate wake-up from exitWhenFinished() to the class's own reaper thread, so re-interrupting while trackers are pending would make refQueue.remove() throw repeatedly in a busy loop, and run() cannot rethrow a checked exception. testExitWhenFinishedClearsInterruptBeforeWaitingForPendingTrackers in FileCleaningTrackerTest asserts that the interrupt is cleared before the next wait (I read this but did not run it).
- `src/test/java/org/apache/commons/io/file/CopyDirectoryVisitorTest.java:70` java:S5845 (CRITICAL BUG, decline): Change the assertion arguments to not compare dissimilar types.
  - false positive
  - Investigation (confidence 0.97, risk low): CopyDirectoryVisitor and DeletingPathVisitor are sibling subclasses of CountingPathVisitor, and both visitors here share the same pathCounters, so CopyDirectoryVisitor.equals passes super.equals and returns false only at its getClass() check. The assertion therefore meaningfully tests that the two types are unequal and is not vacuous (judged from the source; I did not run the tests).
- `src/main/java/org/apache/commons/io/input/BoundedInputStream.java:491` java:S2886 (MAJOR BUG, decline): Synchronize this method to match the synchronization on "setPropagateClose".
  - low confidence (0.55 < 0.7)
  - Investigation (confidence 0.55, risk low): The inconsistency is real: the setter writes the non-volatile `propagateClose` under the monitor and the getter reads it without one, so another thread has no visibility guarantee. Practical impact is very small, because the setter is deprecated and it takes cross-thread mutation to matter; `close()` also reads the field directly, which this fix leaves unchanged, and the stale read itself cannot be reliably reproduced.
- `src/test/java/org/apache/commons/io/file/ReadOnlyDeletionTest.java:157` java:S5783 (CRITICAL BUG, decline): Refactor the code of the lambda to not have multiple invocations throwing the same checked exception.
  - false positive
  - Investigation (confidence 0.95, risk low): The three throwing calls (PathUtils.deleteFile and two Files.walkFileTree) sit in mutually exclusive if/else branches, so only one runs per test case. assertSame also requires the exact injected exception and attempts.get() checks the number of delete attempts, so an unrelated IOException cannot make the test pass. This comes from reading the source; I did not run the test.
- `src/main/java/org/apache/commons/io/input/ReadAheadInputStream.java:127` java:S5164 (MAJOR BUG, decline): Call "remove()" on "BYTE_ARRAY_1".
  - false positive
  - Investigation (confidence 0.85, risk low): BYTE_ARRAY_1 (line 127) is a private static ThreadLocal holding only a one-byte scratch array, used only in read(). The retention is at most one tiny byte[] per reading thread, and that JDK array holds no reference to application objects or the class loader, so there is no meaningful leak.
- `src/test/java/org/apache/commons/io/CopyUtilsTest.java:250` java:S2699 (BLOCKER CODE_SMELL, decline): Add at least one assertion to this test case.
  - false positive
  - Investigation (confidence 0.75, risk low): `testCtor` is a deliberate smoke test of the public, deprecated, empty `CopyUtils` constructor: JUnit fails it if the constructor throws, and its comment says there is nothing else to assert. The rule's observation is literally correct, but an added assertion would check almost nothing more (judged from the source; I did not run the test).
- `src/main/java/org/apache/commons/io/IOCase.java:173` java:S4973 (MAJOR BUG, decline): Strings and Boxed types should be compared using "equals()".
  - false positive
  - Investigation (confidence 0.97, risk low): In IOCase.checkEquals, `str1 == str2` is only a fast path that also makes two nulls equal; unequal references still fall through to a null-guarded `equals` or `equalsIgnoreCase`, so equal content is never missed. I read the tests but did not run them.
- `src/main/java/org/apache/commons/io/input/MessageDigestCalculatingInputStream.java:146` java:S9428 (CRITICAL BUG, decline): Make this MessageDigest a local variable.
  - false positive
  - Investigation (confidence 0.97, risk high): The `MessageDigest` field at line 146 is injected through the constructor and must persist so that successive `data(...)` calls add to one running digest, which the caller reads through `getMessageDigest()`; a local variable would lose that state and break the checksum. The class is documented as not thread safe, and `testNormalUse` in the existing test class exercises it (I read the references to that test but did not run it).
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:276` java:S5863 (MAJOR BUG, decline): Replace this assertion to not have the same actual and expected expression.
  - false positive
  - Investigation (confidence 0.7, risk low): The self-comparison is a deliberate reflexivity and smoke check, repeated across this test class, and lines 273-275 verify the test's real behaviour, so there is no bug. The assertion is admittedly weak, because AccumulatorPathVisitor.equals returns true immediately when this == obj, so removing it would only be cleanup.

## Recommendations (0)

None.

## Skipped (86)

- `src/test/java/org/apache/commons/io/file/CopyDirectoryVisitorTest.java:69` java:S5845: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/EndianUtilsTest.java:35` java:S2699: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/input/ProxyInputStream.java:314` javabugs:S2259: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/FileUtilsDeleteDirectoryLinksTest.java:98` java:S5783: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CountersTest.java:78` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:240` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/FileWriterWithEncodingTest.java:280` java:S5779: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CountersTest.java:71` java:S2699: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/output/AbstractByteArrayOutputStream.java:142` javabugs:S2259: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/input/MessageDigestCalculatingInputStream.java:69` java:S9428: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CountingPathVisitorTest.java:85` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:178` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/filefilter/AbstractIOFileFilterTest.java:113` java:S5845: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/FilesUncheckTest.java:375` java:S2699: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/output/ProxyOutputStream.java:201` javabugs:S2259: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOStreamTest.java:492` java:S5783: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/FilesUncheckTest.java:366` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:162` java:S5863: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/input/MessageDigestInputStream.java:185` java:S9428: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/FilesUncheckTest.java:268` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:146` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/monitor/FileEntryTest.java:58` java:S5845: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/FilesUncheckTest.java:259` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:111` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOStreamTest.java:480` java:S5783: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/PathUtilsTest.java:564` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/AccumulatorPathVisitorTest.java:95` java:S5863: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/input/MessageDigestInputStream.java:150` java:S9428: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/FileUtilsTest.java:1660` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CleaningPathVisitorTest.java:137` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:430` java:S5783: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/FileUtilsTest.java:1510` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CleaningPathVisitorTest.java:120` java:S5863: over tonight's limit of 20
- `src/main/java/org/apache/commons/io/input/MessageDigestInputStream.java:76` java:S9428: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOBaseStreamTest.java:131` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CleaningPathVisitorTest.java:98` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOBiConsumerTest.java:65` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CleaningPathVisitorTest.java:81` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOStreamTest.java:117` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CopyDirectoryVisitorTest.java:93` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOStreamTest.java:111` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/file/CopyDirectoryVisitorTest.java:67` java:S5863: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/function/IOTriConsumerTest.java:50` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/ByteBufferCleanerTest.java:35` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/InfiniteCircularInputStreamTest.java:87` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/ProxyReaderTest.java:73` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/ProxyReaderTest.java:65` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/ReaderInputStreamTest.java:141` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/ReaderInputStreamTest.java:98` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/TimestampedObserverTest.java:69` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/UnsynchronizedBufferedInputStreamTest.java:450` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/UnsynchronizedBufferedInputStreamTest.java:435` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:296` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:284` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:269` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:252` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:242` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/input/XmlStreamReaderTest.java:227` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/IOExceptionListTest.java:66` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/NullPrintStreamTest.java:47` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/NullPrintStreamTest.java:40` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/NullWriterTest.java:96` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/NullWriterTest.java:68` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/NullWriterTest.java:61` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/ProxyWriterTest.java:252` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:104` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:93` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:82` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:72` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:61` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterOutputStreamTest.java:51` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:170` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:165` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:155` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:140` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:135` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:124` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:113` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:103` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:92` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:82` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:62` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:56` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/UncheckedFilterWriterTest.java:50` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/output/XmlStreamWriterTest.java:223` java:S2699: over tonight's limit of 20
- `src/test/java/org/apache/commons/io/serialization/ValidatingObjectInputStreamTest.java:176` java:S2699: over tonight's limit of 20

## Not attempted (0)

None.

## Left out by triage

- 1 × CI, build or analysis settings

Fixes are pull requests in CinnamonfirJ/commons-io.
