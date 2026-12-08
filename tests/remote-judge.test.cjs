const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { format } = require("node:util");
String.prototype.format = function (...args) {
  return format(this.toString(), ...args);
};
require("reflect-metadata");
require("tsconfig-paths").register({ baseUrl: path.resolve(__dirname, "../dist"), paths: { "@/*": ["*"] } });
const { validate } = require("class-validator");
const { plainToInstance } = require("class-transformer");
const {
  parseRemoteProblem,
  remoteVerdict,
  remoteCodeLanguage,
  SubmissionMethod: Method
} = require("../dist/remote-judge/remote-judge.types");
const { RemoteProviderService } = require("../dist/remote-judge/remote-provider.service");
const { RemoteJudgeService } = require("../dist/remote-judge/remote-judge.service");
const { RemoteJudgeMetricsService } = require("../dist/remote-judge/remote-judge-metrics.service");
const {
  RemoteActivateDto,
  RemotePlatformDto,
  SetSubmissionMethodDto
} = require("../dist/remote-judge/remote-judge.dto");
const { RemoteAccountEntity } = require("../dist/remote-judge/remote-account.entity");
const { RemoteWatchEntity } = require("../dist/remote-judge/remote-watch.entity");
const { CodeforcesImportBufferService } = require("../dist/remote-judge/codeforces-import-buffer.service");
const { CodeforcesImportBufferEntity } = require("../dist/remote-judge/codeforces-import-buffer.entity");
const { AtcoderSubmissionStateEntity } = require("../dist/remote-judge/atcoder-submission-state.entity");
const { SubmissionService } = require("../dist/submission/submission.service");
const { SubmissionEntity, ContestSubmissionPhase } = require("../dist/submission/submission.entity");
const { SubmissionDetailEntity } = require("../dist/submission/submission-detail.entity");
const { RemoteSubmissionCompletionEntity } = require("../dist/submission/remote-submission-completion.entity");
const { ProblemEntity, ProblemType } = require("../dist/problem/problem.entity");
const { ProblemFileEntity } = require("../dist/problem/problem-file.entity");
const { ProblemJudgeInfoEntity } = require("../dist/problem/problem-judge-info.entity");
const { ProblemService } = require("../dist/problem/problem.service");
const { SubmissionStatus: Status } = require("../dist/submission/submission-status.enum");

function locks() {
  const jobs = new Map();
  return {
    async lock(key, fn) {
      const previous = jobs.get(key) || Promise.resolve();
      let release;
      const current = new Promise(resolve => {
        release = resolve;
      });
      jobs.set(key, current);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (jobs.get(key) === current) jobs.delete(key);
      }
    }
  };
}

const remote = (overrides = {}) => ({
  id: "101",
  platform: Method.Codeforces,
  handle: "coder",
  contestId: "4",
  taskId: "A",
  submittedAt: 1700000000,
  verdict: "OK",
  status: Status.Accepted,
  language: "GNU C++20",
  time: 31,
  memory: 4096,
  url: "https://codeforces.com/contest/4/submission/101",
  historical: false,
  ...overrides
});
const problem = () => ({
  id: 7,
  type: ProblemType.Traditional,
  submissionMethod: Method.Codeforces,
  isPublic: true,
  remoteProblemKey: "4:A",
  remoteProblem: parseRemoteProblem(Method.Codeforces, "https://codeforces.com/problemset/problem/4/A")
});

test("source parser uses exact HTTPS hosts, preserves actual AtCoder task IDs and rejects arbitrary URLs", () => {
  assert.deepEqual(parseRemoteProblem(Method.Codeforces, "https://codeforces.com/contest/4/problem/a"), {
    contestId: "4",
    taskId: "A",
    url: "https://codeforces.com/problemset/problem/4/A"
  });
  assert.equal(
    parseRemoteProblem(Method.AtCoder, "https://atcoder.jp/contests/abc001/tasks/abc001_1?lang=en").taskId,
    "abc001_1"
  );
  assert.equal(parseRemoteProblem(Method.Local), null);
  for (const url of [
    "http://codeforces.com/problemset/problem/4/A",
    "https://codeforces.com.evil.test/problemset/problem/4/A",
    "https://user@codeforces.com/problemset/problem/4/A",
    "https://codeforces.com:8443/problemset/problem/4/A",
    "https://127.0.0.1/",
    "https://codeforces.com/blog/entry/4",
    "https://atcoder.jp/contests/abc001/tasks/abc001_1"
  ])
    assert.throws(() => parseRemoteProblem(Method.Codeforces, url), /INVALID_REMOTE_URL/);
});

test("binding DTO does not permit a Local platform; source configuration validates partial score denominator", async () => {
  assert.ok((await validate(plainToInstance(RemotePlatformDto, { platform: Method.Local }))).length);
  assert.equal((await validate(plainToInstance(RemotePlatformDto, { platform: Method.AtCoder }))).length, 0);
  assert.ok(
    (
      await validate(
        plainToInstance(SetSubmissionMethodDto, {
          problemId: 1,
          submissionMethod: Method.AtCoder,
          remoteFullScore: 0
        })
      )
    ).length
  );
});

test("verdict mapping preserves pending, failures and unknown final statuses", () => {
  assert.equal(remoteVerdict(Method.Codeforces, "OK"), Status.Accepted);
  assert.equal(remoteVerdict(Method.Codeforces, "COMPILATION_ERROR"), Status.CompilationError);
  assert.equal(remoteVerdict(Method.Codeforces, undefined), Status.Pending);
  assert.equal(remoteVerdict(Method.Codeforces, "TESTING"), Status.Pending);
  assert.equal(remoteVerdict(Method.AtCoder, "3/20"), Status.Pending);
  assert.equal(remoteVerdict(Method.AtCoder, "WJ"), Status.Pending);
  assert.equal(remoteVerdict(Method.AtCoder, "MLE"), Status.MemoryLimitExceeded);
  assert.equal(remoteVerdict(Method.AtCoder, "NEW_UNKNOWN_VERDICT"), Status.JudgementFailed);
});

test("submission activation accepts only a boolean intent and validates the problem context", async () => {
  for (const submissionIntent of [undefined, true, false])
    assert.equal((await validate(plainToInstance(RemoteActivateDto, { problemId: 7, submissionIntent }))).length, 0);
  for (const submissionIntent of ["true", 1, {}])
    assert.ok((await validate(plainToInstance(RemoteActivateDto, { problemId: 7, submissionIntent }))).length);
  assert.ok((await validate(plainToInstance(RemoteActivateDto, { problemId: 0, submissionIntent: true }))).length);
});

test("CF paginates history, retains pending submissions behind the cursor and filters other accounts", async () => {
  const provider = Object.create(RemoteProviderService.prototype);
  const row = id => ({
    id,
    creationTimeSeconds: 1700000000 + id,
    problem: { contestId: 4, index: "A" },
    author: { members: [{ handle: "Coder" }] },
    verdict: "OK",
    programmingLanguage: "GNU C++20",
    timeConsumedMillis: 3,
    memoryConsumedBytes: 1024
  });
  const requests = [];
  provider.codeforces = async (_, params) => {
    assert.equal(params.count, "5");
    requests.push(params.from);
    return params.from === "1"
      ? Array.from({ length: 5 }, (_, i) => row(105 - i))
      : [{ ...row(100), verdict: "TESTING" }, row(99), { ...row(98), author: { members: [{ handle: "somebody" }] } }];
  };
  const account = { platform: Method.Codeforces, handle: "coder", cursor: "0", scan: null };
  const first = await provider.getPage(account);
  assert.equal(first.more, true);
  assert.equal(first.cursor, "0");
  const last = await provider.getPage({ ...account, scan: first.scan });
  assert.deepEqual(requests, ["1", "6"]);
  assert.equal(last.cursor, "99");
  assert.equal(last.pending, true);
  assert.equal(last.scan, null);
  assert.equal(last.submissions.length, 2);
});

test("ownership proof reads only the exact profile field", async () => {
  const provider = Object.create(RemoteProviderService.prototype);
  provider.codeforces = async () => [{ handle: "Coder", organization: "NSOJ-secret" }];
  assert.equal(await provider.verifyProfile(Method.Codeforces, "coder", "NSOJ-secret"), true);
  assert.equal(await provider.verifyProfile(Method.Codeforces, "someone", "NSOJ-secret"), false);
  await assert.rejects(
    provider.verifyProfile(Method.AtCoder, "coder", "NSOJ-secret"),
    /REMOTE_ATCODER_SESSION_REQUIRED/
  );
});

function submissionFixture() {
  const service = Object.create(SubmissionService.prototype);
  const stored = new Map(),
    details = new Map();
  const completions = new Map();
  const emitted = [];
  const writes = [];
  let nextId = 1;
  const counts = { submissions: 0, userSubmissions: 0, accepted: 0, userAccepted: 0, review: 0, events: 0, contest: 0 };
  const save = async item => {
    writes.push(item.constructor.name);
    if (item instanceof SubmissionEntity) {
      if (!item.id) item.id = nextId++;
      stored.set(item.id, structuredClone(item));
    } else if (item instanceof SubmissionDetailEntity) details.set(item.submissionId, structuredClone(item));
    return item;
  };
  service.lockService = locks();
  const completionRepository = {
    findOneBy: async ({ submissionId }) => structuredClone(completions.get(submissionId)),
    find: async () => [...completions.values()],
    save: async job => completions.set(job.submissionId, structuredClone(job)),
    delete: async ({ submissionId }) => completions.delete(submissionId),
    update: async ({ submissionId }, change) => Object.assign(completions.get(submissionId), change)
  };
  const getRepository = entity => {
    assert.equal(entity, RemoteSubmissionCompletionEntity);
    return completionRepository;
  };
  service.connection = {
    getRepository,
    transaction: async (...args) => {
      const snapshots = [stored, details, completions].map(rows => [rows, structuredClone(rows)]);
      const before = { ...counts };
      try {
        return await args.at(-1)({
          getRepository,
          save,
          increment: async (entity, _, field) => {
            if (entity === ProblemEntity && field === "submissionCount") counts.submissions++;
            if (entity !== ProblemEntity && field === "submissionCount") counts.userSubmissions++;
          }
        });
      } catch (error) {
        for (const [rows, snapshot] of snapshots) {
          rows.clear();
          for (const [key, value] of snapshot) rows.set(key, value);
        }
        Object.assign(counts, before);
        throw error;
      }
    }
  };
  service.submissionRepository = {
    findOneBy: async where => {
      const item = [...stored.values()].find(row => Object.entries(where).every(([key, value]) => row[key] === value));
      return item ? Object.assign(new SubmissionEntity(), structuredClone(item)) : null;
    }
  };
  service.submissionDetailRepository = {
    findOneBy: async where =>
      Object.assign(new SubmissionDetailEntity(), structuredClone(details.get(where.submissionId)))
  };
  service.problemService = {
    updateProblemStatistics: async (_, __, accepted) => {
      counts.accepted += accepted;
    }
  };
  service.userService = {
    updateUserAcceptedCount: async (_, __, transition) => {
      counts.userAccepted += transition === "NON_AC_TO_AC" ? 1 : -1;
      return true;
    }
  };
  service.submissionStatisticsService = { invalidateProblemStatistics: async () => {} };
  service.contestService = { onSubmissionUpdated: async () => counts.contest++ };
  service.problemReviewService = { onAcceptedSubmission: async () => counts.review++ };
  service.metricSubmissionJudgeTime = { observe() {} };
  service.problemTypeFactoryService = {
    type: () => ({ getTimeAndMemoryUsedFromFinishedSubmissionProgress: () => ({ timeUsed: 0, memoryUsed: 0 }) })
  };
  service.submissionProgressService = {
    emitSubmissionEvent: async (_, __, progress) => {
      counts.events++;
      emitted.push(progress);
    }
  };
  return { service, stored, details, completions, counts, emitted, writes };
}

test("a failed ranklist rebuild is replayed from the committed result without querying the original site again", async () => {
  const { service, stored, completions, counts } = submissionFixture();
  service.contestService.onSubmissionUpdated = async () => { throw new Error("temporary ranking error"); };
  await service.importRemoteSubmission({ id: 1 }, problem(), remote(), { id: 20, problemIndex: 1 });
  assert.equal(stored.get(1).status, Status.Accepted);
  assert.equal(counts.accepted, 1);
  assert.equal(counts.events, 0);
  assert.equal(completions.get(1).failures, 1);
  completions.get(1).nextAttemptAt = new Date(0);
  service.contestService.onSubmissionUpdated = async () => counts.contest++;
  await service.retryRemoteCompletions();
  assert.equal(completions.size, 0);
  assert.equal(counts.contest, 1);
  assert.equal(counts.accepted, 1);
  assert.equal(counts.events, 1);
});

test("a failed terminal write rolls back metadata, score and resources together", async () => {
  const { service, stored } = submissionFixture();
  const task = problem();
  task.remoteProblem.fullScore = 100;
  const earlier = remote({ status: Status.PartiallyCorrect, verdict: "PARTIAL", points: 20 });
  await service.importRemoteSubmission({ id: 1 }, task, earlier);
  const transaction = service.connection.transaction;
  service.connection.transaction = (isolation, update) => transaction(isolation, async manager => {
    await update(manager);
    throw new Error("rolled back");
  });
  const latest = { ...earlier, points: 50, time: 66 };
  await assert.rejects(service.importRemoteSubmission({ id: 1 }, task, latest), /rolled back/);
  assert.deepEqual([stored.get(1).remote.points, stored.get(1).score, stored.get(1).timeUsed], [20, 20, 31]);
  service.connection.transaction = transaction;
  await service.importRemoteSubmission({ id: 1 }, task, latest);
  assert.deepEqual([stored.get(1).remote.points, stored.get(1).score, stored.get(1).timeUsed], [50, 50, 66]);
});

test("an older CF history snapshot can fill in source while preserving the newer live grade", async () => {
  const { service, stored, details, counts } = submissionFixture();
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ observedAt: 200 }));
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({
    observedAt: 100, status: Status.WrongAnswer, verdict: "WRONG_ANSWER", sourceCode: "int main() {}"
  }));
  assert.equal(stored.get(1).status, Status.Accepted);
  assert.equal(stored.get(1).remote.verdict, "OK");
  assert.equal(details.get(1).content.code, "int main() {}");
  assert.equal(counts.accepted, 1);
});

test("concurrent and repeated sync creates one real submission, with original timestamp and resource usage", async () => {
  const { service, stored, details, counts } = submissionFixture();
  await Promise.all(Array.from({ length: 4 }, () => service.importRemoteSubmission({ id: 1 }, problem(), remote())));
  assert.equal(stored.size, 1);
  const saved = [...stored.values()][0];
  assert.equal(+saved.submitTime, 1700000000000);
  assert.equal(saved.timeUsed, 31);
  assert.equal(saved.memoryUsed, 4);
  assert.equal(saved.remote.memory, 4096);
  assert.equal(saved.score, 100);
  assert.equal(saved.taskId, null);
  assert.equal(details.get(saved.id).result.progressType, "Finished");
  assert.deepEqual(counts, {
    submissions: 1,
    userSubmissions: 1,
    accepted: 1,
    userAccepted: 1,
    review: 1,
    events: 1,
    contest: 0
  });
  await service.importRemoteSubmission({ id: 2 }, problem(), remote());
  assert.equal([...stored.values()][0].submitterId, 1);
  assert.equal(stored.size, 1);
});

test("AtCoder JSON grades update immediately and make source eligible as soon as a final grade is received", async t => {
  const { parseAtcoderStatuses } = require("../dist/remote-judge/atcoder-status.parser");
  const { service, stored, details } = submissionFixture();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const submittedAt = Math.floor((now - 3600000) / 1000);
  const incoming = remote({ platform: Method.AtCoder, status: Status.Pending, verdict: "WJ", submittedAt });
  const target = problem();
  target.remoteProblem.fullScore = 200;
  await service.importRemoteSubmission({ id: 1 }, target, incoming);
  assert.equal(stored.get(1).remote.sourceSync.nextAttemptAt, undefined);
  assert.equal(stored.get(1).remote.sourceSync.readyAt, undefined);
  const [updated] = parseAtcoderStatuses(
    JSON.stringify({
      Result: { [incoming.id]: { Html: "<td>WA</td><td>12 ms</td><td>1,024 KiB</td>", Score: "100" } }
    }),
    [incoming]
  );
  now += 30000;
  await service.importRemoteSubmission({ id: 1 }, target, updated);
  const deadline = stored.get(1).remote.sourceSync.nextAttemptAt;
  assert.equal(Date.parse(deadline), now);
  assert.equal(stored.get(1).remote.sourceSync.readyAt, deadline);
  now += 20000;
  await service.importRemoteSubmission({ id: 1 }, target, updated);
  assert.equal(stored.get(1).status, Status.WrongAnswer);
  assert.equal(stored.get(1).remote.points, 100);
  assert.equal(stored.get(1).score, 50);
  assert.equal(stored.get(1).remote.sourceSync.status, "Pending");
  assert.equal(stored.get(1).remote.sourceSync.nextAttemptAt, deadline);
  assert.equal(details.get(1).content.code, "");
});

test("AtCoder source-only backfill preserves verdicts, results and all statistics across concurrent result sync", async () => {
  const { service, stored, details, counts, writes } = submissionFixture();
  const incoming = remote({ platform: Method.AtCoder });
  await service.importRemoteSubmission({ id: 1 }, problem(), incoming);
  const expected = structuredClone(stored.get(1));
  assert.equal(expected.remote.sourceSync.status, "Pending");
  const beforeCounts = { ...counts };
  const beforeResult = structuredClone(details.get(1).result);
  await Promise.all([
    service.saveRemoteSource(expected, "// private AtCoder code\r\nint main() {}\n"),
    service.importRemoteSubmission({ id: 1 }, problem(), incoming)
  ]);
  assert.deepEqual(counts, beforeCounts);
  assert.deepEqual(details.get(1).result, beforeResult);
  assert.equal(details.get(1).content.code, "// private AtCoder code\r\nint main() {}\n");
  assert.equal(stored.get(1).remote.sourceAvailable, true);
  assert.equal(stored.get(1).remote.sourceSync.status, "Available");
  assert.equal(stored.get(1).remote.sourceSync.nextAttemptAt, undefined);
  assert.equal(stored.get(1).status, expected.status);
  const meta = await service.getSubmissionBasicMeta(Object.assign(new SubmissionEntity(), stored.get(1)));
  assert.equal(meta.remote.sourceStatus, "Available");
  assert.doesNotMatch(JSON.stringify(meta), /private AtCoder code|sourceSync/);
  const beforeWrites = writes.length;
  await service.saveRemoteSource(expected, "different code");
  assert.equal(writes.length, beforeWrites);
});

test("source-only saves reject changed ownership and oversized UTF-8 before writing", async () => {
  const { service, stored, details } = submissionFixture();
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ platform: Method.AtCoder }));
  const expected = structuredClone(stored.get(1));
  await assert.rejects(service.saveRemoteSource({ ...expected, submitterId: 2 }, "attacker"), /IDENTITY_MISMATCH/);
  await assert.rejects(service.saveRemoteSource(expected, "中".repeat(400000)), /TOO_LARGE/);
  assert.equal(details.get(1).content.code, "");
  assert.equal(stored.get(1).remote.sourceAvailable, undefined);
});

test("AtCoder grade polling preserves persistent JSON source cooldowns and hides internal queue state", async () => {
  const { service, stored, counts, writes } = submissionFixture();
  const incoming = remote({ platform: Method.AtCoder });
  await service.importRemoteSubmission({ id: 1 }, problem(), incoming);
  const sourceSync = {
    status: "Failed",
    readyAt: stored.get(1).remote.sourceSync.readyAt,
    nextAttemptAt: "2026-10-22T12:00:00.000Z",
    failures: 4,
    error: "REMOTE_RATE_LIMITED"
  };
  stored.get(1).remote.sourceSync = structuredClone(sourceSync);
  const before = { ...counts },
    beforeWrites = writes.length;
  await service.importRemoteSubmission({ id: 1 }, problem(), incoming);
  assert.deepEqual(stored.get(1).remote.sourceSync, sourceSync);
  assert.deepEqual(counts, before);
  assert.equal(writes.length, beforeWrites);
  const meta = await service.getSubmissionBasicMeta(Object.assign(new SubmissionEntity(), stored.get(1)));
  assert.equal(meta.remote.sourceStatus, "Failed");
  assert.equal(meta.remote.sourceError, "REMOTE_RATE_LIMITED");
  assert.equal(meta.remote.sourceRetryAt, sourceSync.nextAttemptAt);
  assert.equal(meta.remote.sourceSync, undefined);
});

test("source and test summary backfills update existing records without leaking code or recounting results", async () => {
  const { service, stored, details, counts, writes } = submissionFixture();
  await service.importRemoteSubmission({ id: 1 }, problem(), remote());
  const before = { ...counts };
  const code = "// private source\nint main() {}\n";
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({ sourceCode: code, passedTestCount: 17, testset: "TESTS" })
  );
  const saved = [...stored.values()][0];
  assert.equal(details.get(saved.id).content.code, code);
  assert.equal(saved.remote.sourceAvailable, true);
  assert.equal(saved.remote.sourceSync, undefined, "CF retains its existing account-level source state");
  assert.equal(saved.remote.passedTestCount, 17);
  assert.equal(saved.remote.testset, "TESTS");
  assert.equal(saved.remote.sourceCode, undefined);
  assert.doesNotMatch(JSON.stringify(await service.getSubmissionBasicMeta(saved)), /private source/);
  assert.deepEqual(counts, before);
  const writeCount = writes.length;
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({ sourceCode: code, passedTestCount: 17, testset: "TESTS" })
  );
  assert.equal(writes.length, writeCount, "unchanged source and summaries must not be rewritten each poll");
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ passedTestCount: 0, testset: "PRETESTS" }));
  assert.equal(details.get(saved.id).content.code, code);
  assert.equal([...stored.values()][0].remote.passedTestCount, 0);
  assert.equal([...stored.values()][0].remote.sourceAvailable, true);
  await service.importRemoteSubmission({ id: 2 }, problem(), remote({ sourceCode: "attacker" }));
  assert.equal(details.get(saved.id).content.code, code);
});

test("pending and compilation-error submissions retain code; oversized sources never enter metadata", async () => {
  const { service, stored, details } = submissionFixture();
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({
      status: Status.Pending,
      verdict: "TESTING",
      sourceCode: "bad code",
      passedTestCount: 0,
      testset: "PRETESTS"
    })
  );
  assert.equal(details.get(1).content.code, "bad code");
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({ status: Status.CompilationError, verdict: "COMPILATION_ERROR" })
  );
  assert.equal(stored.get(1).status, Status.CompilationError);
  assert.equal(details.get(1).content.code, "bad code");
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({ id: "102", sourceCode: "x".repeat(1024 * 1024 + 1) })
  );
  assert.equal(details.get(2).content.code, "");
  assert.equal(stored.get(2).remote.sourceAvailable, undefined);
  assert.equal(stored.get(2).remote.sourceCode, undefined);
});

test("pending becomes final once; historical results update live pages without review or celebration", async () => {
  const { service, stored, counts, emitted } = submissionFixture();
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({ status: Status.Pending, verdict: "TESTING", historical: true })
  );
  assert.equal(counts.accepted, 0);
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ historical: true }));
  assert.equal(stored.size, 1);
  assert.equal(counts.accepted, 1);
  assert.equal(counts.review, 0);
  assert.equal(counts.events, 1);
  assert.equal(emitted[0].isFirstAccepted, false);
});

test("a lagging history index cannot overwrite an original-site verdict across sync turns", async () => {
  const { service, stored } = submissionFixture();
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ resultSource: "AtCoderProblems" }));
  await service.importRemoteSubmission({ id: 1 }, problem(), remote({ resultSource: "OriginalSite" }));
  assert.equal(stored.values().next().value.remote.resultSource, "OriginalSite");
  await service.importRemoteSubmission(
    { id: 1 },
    problem(),
    remote({
      resultSource: "AtCoderProblems",
      verdict: "WA",
      status: Status.WrongAnswer
    })
  );
  assert.equal(stored.values().next().value.status, Status.Accepted);
});

test("contest records use the ordinary submission table without duplicate practice records", async () => {
  const { service, stored, counts } = submissionFixture();
  await service.importRemoteSubmission({ id: 1 }, problem(), remote(), {
    id: 20,
    problemIndex: 2,
    phase: ContestSubmissionPhase.Official
  });
  await service.importRemoteSubmission({ id: 1 }, problem(), remote());
  assert.equal(stored.size, 1);
  assert.equal([...stored.values()][0].contestId, 20);
  assert.equal(counts.submissions, 1);
  assert.equal(counts.contest, 1);
});

test("partial scores are normalized only using configured original maximum", async () => {
  const { service, stored } = submissionFixture();
  const target = problem();
  target.remoteProblem.fullScore = 400;
  await service.importRemoteSubmission(
    { id: 1 },
    target,
    remote({ status: Status.PartiallyCorrect, verdict: "PARTIAL", points: 150 })
  );
  assert.equal([...stored.values()][0].score, 38);
});

test("remote files and direct local submissions are rejected on the server", async () => {
  const service = Object.create(ProblemService.prototype);
  assert.throws(() => service.assertLocalFiles(problem()), /REMOTE_FILES_DISABLED/);
  assert.doesNotThrow(() => service.assertLocalFiles({ submissionMethod: Method.Local }));
  assert.deepEqual(await service.getProblemFiles(problem(), "TestData"), []);
  assert.deepEqual(await service.listProblemFiles(problem(), "AdditionalFile"), []);
  await assert.rejects(
    Object.create(SubmissionService.prototype).createSubmission({ id: 1 }, problem(), {}, null),
    /USE_REMOTE_SUBMISSION/
  );
});

test("switching requires modify permission, empty files and no pending submissions", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  let permission = false,
    files = 0,
    pending = 0,
    updates = 0;
  service.audit = { log: async () => {} };
  service.problems = {
    findProblemById: async () => problem(),
    userHasPermission: async () => permission,
    clearProblemPreprocessedJudgeInfoCache: async () => {},
    lockProblemById: async (_, __, callback) => callback(problem())
  };
  service.connection = {
    getRepository: entity => ({ countBy: async () => (entity === ProblemFileEntity ? files : pending) }),
    transaction: async callback =>
      callback({
        delete: async () => {},
        update: async () => {
          updates++;
        }
      })
  };
  const request = {
    problemId: 7,
    submissionMethod: Method.AtCoder,
    remoteUrl: "https://atcoder.jp/contests/abc001/tasks/abc001_1"
  };
  await assert.rejects(service.setMethod({ id: 1 }, request), /Forbidden/);
  permission = true;
  files = 1;
  await assert.rejects(service.setMethod({ id: 1 }, request), /REMOVE_FILES_FIRST/);
  files = 0;
  pending = 1;
  await assert.rejects(service.setMethod({ id: 1 }, request), /PENDING_SUBMISSIONS/);
  pending = 0;
  await service.setMethod({ id: 1 }, request);
  assert.equal(updates, 1);
});

function methodFixture(method = Method.Local, enabled = false) {
  const storedProblem = { ...problem(), submissionMethod: method };
  const judge = { problemId: 7, judgeInfo: { subtasks: [] }, submittable: enabled };
  const cached = new Map();
  const cacheDeletes = [];
  const problems = Object.create(ProblemService.prototype);
  problems.findProblemById = async () => ({ ...storedProblem });
  problems.userHasPermission = async () => true;
  problems.lockProblemById = async (_, __, callback) => callback({ ...storedProblem });
  problems.problemJudgeInfoRepository = { findOneBy: async () => ({ ...judge }) };
  problems.getProblemFiles = async () => [];
  problems.problemTypeFactoryService = { type: () => ({ preprocessJudgeInfo: info => info }) };
  problems.redisService = {
    cacheGet: async key => cached.get(key) ?? null,
    cacheSet: async (key, value) => cached.set(key, value),
    cacheDelete: async key => {
      cacheDeletes.push(key);
      cached.delete(key);
    }
  };
  const service = Object.create(RemoteJudgeService.prototype);
  service.problems = problems;
  service.audit = { log: async () => {} };
  service.connection = {
    getRepository: () => ({ countBy: async () => 0 }),
    transaction: async callback =>
      callback({
        delete: async () => {},
        update: async (entity, _, values) => {
          if (entity === ProblemEntity) Object.assign(storedProblem, values);
          else if (entity === ProblemJudgeInfoEntity) Object.assign(judge, values);
          else assert.fail("Unexpected updated entity");
        }
      })
  };
  return { service, problems, storedProblem, judge, cacheDeletes };
}

for (const [method, url] of [
  [Method.Codeforces, "https://codeforces.com/problemset/problem/4/A"],
  [Method.AtCoder, "https://atcoder.jp/contests/abc001/tasks/abc001_1"]
]) {
  test(`switching an un-submittable local problem without test data to ${method} enables submissions and clears cached state`, async () => {
    const { service, problems, storedProblem, judge, cacheDeletes } = methodFixture();
    assert.equal((await problems.getProblemPreprocessedJudgeInfo(storedProblem))[1], false);
    await service.setMethod({ id: 1 }, { problemId: 7, submissionMethod: method, remoteUrl: url });
    assert.equal(judge.submittable, true);
    assert.equal((await problems.getProblemJudgeInfo(storedProblem))[1], true);
    assert.equal((await problems.getProblemPreprocessedJudgeInfo(storedProblem))[1], true);
    assert.equal(cacheDeletes.length, 1);
  });
}

test("remote submission toggles clear cached state in both directions and honor an explicit disabled setting", async () => {
  const { service, problems, storedProblem, judge } = methodFixture();
  const request = {
    problemId: 7,
    submissionMethod: Method.Codeforces,
    remoteUrl: "https://codeforces.com/problemset/problem/4/A"
  };
  for (const submittable of [false, true, false]) {
    await problems.getProblemPreprocessedJudgeInfo(storedProblem);
    await service.setMethod({ id: 1 }, { ...request, submittable });
    assert.equal(judge.submittable, submittable);
    assert.equal((await problems.getProblemPreprocessedJudgeInfo(storedProblem))[1], submittable);
  }
});

test("editing an existing remote problem or switching back to local preserves a disabled setting when omitted", async () => {
  const { service, judge } = methodFixture(Method.Codeforces);
  await service.setMethod(
    { id: 1 },
    {
      problemId: 7,
      submissionMethod: Method.AtCoder,
      remoteUrl: "https://atcoder.jp/contests/abc001/tasks/abc001_1"
    }
  );
  assert.equal(judge.submittable, false);
  await service.setMethod({ id: 1 }, { problemId: 7, submissionMethod: Method.Local });
  assert.equal(judge.submittable, false);
});

test("failed method changes do not invalidate the problem cache", async () => {
  const { service, cacheDeletes } = methodFixture();
  service.connection.transaction = async () => {
    throw new Error("transaction failed");
  };
  await assert.rejects(
    service.setMethod(
      { id: 1 },
      {
        problemId: 7,
        submissionMethod: Method.Codeforces,
        remoteUrl: "https://codeforces.com/problemset/problem/4/A"
      }
    ),
    /transaction failed/
  );
  assert.deepEqual(cacheDeletes, []);
});

test("contest context selects by original time, checks membership and rejects historical AC", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  const imported = [];
  service.problems = {
    lockProblemById: async (_, __, callback) => callback(problem()),
    getProblemJudgeInfo: async () => [{}, true],
    userHasPermission: async () => true
  };
  service.contests = {
    getContestAccessRestriction: async () => [],
    findContestById: async id => ({ id, problemIds: [7] }),
    userHasPermission: async () => true,
    getSubmissionPhase: (_, date) => (+date >= 1700000000000 && +date < 1700000100000 ? "official" : null)
  };
  service.submissions = { importRemoteSubmission: async (_, __, ___, context) => imported.push(context) };
  const account = { platform: Method.Codeforces, handle: "coder", verifiedAt: new Date(1690000000000) };
  const watches = [
    {
      id: 1,
      problemId: 7,
      contestId: 20,
      contestProblemIndex: 1,
      startedAt: new Date(1700000000000),
      until: new Date(1700000100000)
    }
  ];
  await service.importResult(account, { id: 1 }, remote({ submittedAt: 1700000050 }), [problem()], watches);
  assert.equal(imported.pop().id, 20);
  await service.importResult(account, { id: 1 }, remote({ submittedAt: 1699999900 }), [problem()], watches);
  assert.equal(imported.pop(), undefined);
  service.contests.userHasPermission = async () => false;
  service.problems.userHasPermission = async () => false;
  await service.importResult(account, { id: 1 }, remote({ submittedAt: 1700000050 }), [problem()], watches);
  assert.equal(imported.length, 0);
});

test("new contests attribute delayed remote results using the original time and the registration window", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  const imported = [];
  const interval = { start: 1700000000, join: 1700000010, withdraw: 1700000070, end: 1700000100 };
  service.problems = {
    lockProblemById: async (_, __, callback) => callback(problem()),
    getProblemJudgeInfo: async () => [{}, true],
    userHasPermission: async () => false
  };
  service.contests = {
    getContestAccessRestriction: async () => [{ id: 99 }],
    findContestById: async id => ({ id, problemIds: [7], groupIds: [20, 30] }),
    getSubmissionPhase: (_, date) => (+date < interval.end * 1000 ? "official" : null),
    canSubmitInContest: async (_, contest, phase, originalTime) => {
      assert.equal(contest.id, 20);
      assert.equal(phase, "official");
      return +originalTime >= interval.join * 1000 && +originalTime < interval.withdraw * 1000;
    }
  };
  service.submissions = { importRemoteSubmission: async (_, __, ___, context) => imported.push(context) };
  const account = { platform: Method.Codeforces, handle: "coder", verifiedAt: new Date(1690000000000) };
  const watches = [
    {
      id: 1,
      problemId: 7,
      contestId: 20,
      contestProblemIndex: 1,
      startedAt: new Date(interval.start * 1000),
      until: new Date(interval.end * 1000)
    }
  ];
  for (const submittedAt of [interval.join - 1, interval.join, interval.withdraw]) {
    await service.importResult(account, { id: 1 }, remote({ submittedAt }), [problem()], watches);
  }
  assert.deepEqual(imported, [{ id: 20, problemIndex: 1, phase: "official" }]);
});

test("binding proof is NSOJ- plus six letters and verifies unchanged on both platforms", async () => {
  for (const platform of [Method.Codeforces]) {
    const service = Object.create(RemoteJudgeService.prototype);
    const pending = new Map();
    const saved = [];
    service.lockService = locks();
    service.configService = { config: {} };
    service.redisService = {
      getSharedClient: () => ({
        set: async (key, value, mode, seconds) => {
          if (key === `remote-bind:1:${platform}`) {
            assert.equal(mode, "EX");
            assert.equal(seconds, 900);
          }
          pending.set(key, value);
          return "OK";
        },
        get: async key => pending.get(key) ?? null,
        del: async key => pending.delete(key)
      })
    };
    service.accounts = {
      findOneBy: async () => undefined,
      findBy: async () => saved,
      create: value => value,
      save: async value => saved.push(value)
    };
    const { code, expiresIn } = await service.beginBinding({ id: 1 }, { platform, handle: "Coder" });
    assert.equal(code.length, 11);
    assert.match(code, /^NSOJ-[A-Z]{6}$/);
    assert.equal(expiresIn, 900);
    assert.deepEqual(JSON.parse(pending.get(`remote-bind:1:${platform}`)), { handle: "Coder", code });

    const provider = Object.create(RemoteProviderService.prototype);
    provider.codeforces = async () => [{ handle: "Coder", organization: code }];
    service.provider = provider;
    await service.verifyBinding({ id: 1 }, platform);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].platform, platform);
    assert.equal(saved[0].handle, "Coder");
    assert.equal(pending.has(`remote-bind:1:${platform}`), false);
  }
});

test("two users cannot bind the same remote handle with different capitalization", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  const stored = [];
  service.lockService = locks();
  service.configService = { config: {} };
  service.provider = { verifyProfile: async () => true };
  service.redisService = {
    getSharedClient: () => ({
      get: async key => JSON.stringify({ handle: key.includes(":1:") ? "Coder" : "coder", code: "secret" }),
      set: async () => "OK",
      del: async () => {}
    })
  };
  service.accounts = {
    findOneBy: async where => stored.find(row => Object.entries(where).every(([key, value]) => row[key] === value)),
    findBy: async where => stored.filter(row => row.userId === where.userId),
    create: value => value,
    save: async value => {
      stored.push({ id: stored.length + 1, ...value });
    }
  };
  const results = await Promise.allSettled([
    service.verifyBinding({ id: 1 }, Method.Codeforces),
    service.verifyBinding({ id: 2 }, Method.Codeforces)
  ]);
  assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(stored.length, 1);
  assert.match(results.find(item => item.status === "rejected").reason.message, /ACCOUNT_ALREADY_BOUND/);
});

test("problem visits queue a coalesced history backfill without resetting an in-flight scan or bypassing cooldown", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  service.provider = { getCodeforcesCooldownMs: async () => 0 };
  const nextSyncAt = new Date(Date.now() + 60000);
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    handle: "coder",
    cursor: "900",
    scan: null,
    nextSyncAt
  };
  let watch;
  service.lockService = locks();
  service.configService = { config: {} };
  service.context = async () => ({ problem: problem() });
  service.problems = { getProblemJudgeInfo: async () => [{}, true] };
  service.accounts = {
    findOneBy: async () => account,
    findBy: async () => [account],
    update: async (_, value) => Object.assign(account, value)
  };
  service.watches = {
    findOne: async () => watch,
    create: value => value,
    save: async value => {
      watch = { id: 1, ...value };
    },
    update: async (_, value) => Object.assign(watch, value)
  };
  await service.activate({ id: 1 }, { problemId: 7 });
  assert.equal(account.cursor, "900");
  assert.equal(account.codeforcesSyncState.historyRequested, true);
  account.cursor = "950";
  account.scan = { offset: 41, head: 1000 };
  await service.activate({ id: 1 }, { problemId: 7 });
  assert.equal(account.cursor, "950");
  assert.equal(account.scan.offset, 41);
  assert.equal(account.nextSyncAt, nextSyncAt);
  assert.ok(account.activeUntil > new Date());
});

function importBufferFixture() {
  const service = Object.create(CodeforcesImportBufferService.prototype);
  const stored = new Map();
  const key = row => `${row.accountId}:${row.batch}:${row.remoteId}`;
  const matches = (row, where) =>
    Object.entries(where).every(([name, value]) => {
      if (value?.type === "not") return row[name] !== value.value;
      if (value?.type === "in") return value.value.includes(row[name]);
      return row[name] === value;
    });
  service.entries = {
    upsert: async row => stored.set(key(row), structuredClone(row)),
    delete: async where => {
      for (const [id, row] of stored) if (matches(row, where)) stored.delete(id);
    },
    find: async options => {
      assert.deepEqual(options.order, { submittedAt: "ASC", remoteId: "ASC" });
      assert.equal(options.take, 101);
      return [...stored.values()]
        .filter(row => matches(row, options.where))
        .sort((a, b) => a.submittedAt - b.submittedAt || Number(a.remoteId) - Number(b.remoteId))
        .slice(0, options.take)
        .map(row => structuredClone(row));
    }
  };
  return { service, stored };
}

function workerFixture(candidate) {
  const service = Object.create(RemoteJudgeService.prototype);
  const updates = [],
    filters = [];
  let requests = 0;
  service.configService = { config: {} };
  service.accounts = {
    createQueryBuilder: () => {
      const builder = {
        where: sql => {
          filters.push(sql);
          return builder;
        },
        orderBy: () => builder,
        limit: () => builder,
        getOne: async () => candidate
      };
      return builder;
    },
    findOneBy: async () => candidate,
    update: async (_, value) => {
      updates.push(value);
      Object.assign(candidate, value);
    }
  };
  service.redisService = { getSharedClient: () => ({ set: async () => "OK", eval: async () => 1 }) };
  service.lockService = locks();
  service.codeforcesImportBuffer = importBufferFixture().service;
  service.users = { findUserById: async () => ({ id: 1, isActive: true }) };
  service.provider = {
    getCodeforcesCooldownMs: async () => 0,
    getAtcoderSessionContext: async accountId => ({ accountId, session: "private-session", cooldownMs: 0 }),
    getPage: async () => {
      requests++;
      throw new Error("REMOTE_UNAVAILABLE");
    }
  };
  return { service, updates, filters, requestCount: () => requests };
}

function submissionActivationFixture(overrides = {}) {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    handle: "coder",
    cursor: "900",
    nextSyncAt: new Date(Date.now() + 300000),
    failures: 0,
    codeforcesSyncState: { idlePolls: 4, historyRequested: true, nextHistoryAt: Date.now() + 3600000 },
    ...overrides
  };
  const fixture = workerFixture(account);
  const { service } = fixture;
  service.accounts.findBy = async () => [account];
  service.context = async () => ({ problem: { ...problem(), submissionMethod: account.platform } });
  service.problems = { getProblemJudgeInfo: async () => [{}, true] };
  service.watches = {
    findOne: async () => ({ id: 1, contestId: 0, until: new Date(Date.now() + 600000) }),
    update: async () => {}
  };
  return { ...fixture, account };
}

test("clicking a CF submission schedules a separate live poll while preserving history state", async () => {
  const scan = { offset: 41, head: 1000, bufferKey: "batch" };
  const { service, account, requestCount } = submissionActivationFixture({ scan });
  const before = Date.now();
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  assert.ok(+account.nextSyncAt > Date.now() + 5000);
  assert.ok(+account.codeforcesLiveAt >= before + 5000);
  assert.ok(+account.codeforcesLiveAt <= Date.now() + 5000);
  assert.ok(account.codeforcesSyncState.submissionUntil >= before + 120000);
  assert.equal(account.codeforcesSyncState.idlePolls, 0);
  assert.equal(account.codeforcesSyncState.historyRequested, true);
  assert.equal(account.cursor, "900");
  assert.deepEqual(account.scan, scan);
  assert.equal(account.catchUpRequested, true);
  assert.equal(requestCount(), 0, "the activation endpoint schedules work without calling CF");
  const due = account.codeforcesLiveAt;
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  assert.equal(+account.codeforcesLiveAt, +due, "repeated clicks must not postpone a queued sync");
  const until = account.codeforcesSyncState.submissionUntil;
  await service.activate({ id: 1 }, { problemId: 7 });
  assert.equal(+account.codeforcesLiveAt, +due);
  assert.equal(account.codeforcesSyncState.submissionUntil, until, "ordinary heartbeats cannot extend the fast window");
});

test("CF live results are imported while the older history collection remains at its own checkpoint", async () => {
  const scan = { offset: 41, head: 1000, bufferKey: "batch" };
  const { service, account, requestCount } = submissionActivationFixture({ scan, cursor: "0" });
  const historicalAt = account.nextSyncAt;
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  account.codeforcesLiveAt = new Date(0);
  service.provider.getCodeforcesLivePage = async (_, state) => {
    assert.equal(state.scan, undefined);
    assert.equal(state.cursor, "0");
    return { submissions: [remote({ id: "1001" })], cursor: "1001", scan: null, more: false, pending: false };
  };
  service.watches.findBy = async () => [];
  service.remoteProblems = async () => [];
  const imported = [];
  service.importResult = async (_, __, row) => imported.push(row.id);
  await service.tick(Method.Codeforces);
  assert.deepEqual(imported, ["1001"]);
  assert.equal(account.codeforcesLiveState.cursor, "1001");
  assert.equal(account.nextSyncAt, historicalAt);
  assert.deepEqual(account.scan, scan);
  assert.equal(requestCount(), 0);
});

test("a CF platform cooldown still allows staged results to be imported without making a request", async () => {
  const scan = { offset: 41, head: 1000, bufferKey: "batch", importCursor: "1000" };
  const { service, account, requestCount } = submissionActivationFixture({ scan, nextSyncAt: new Date(0) });
  await service.codeforcesImportBuffer.stage(account.id, "batch", [remote()]);
  service.provider.getCodeforcesCooldownMs = async () => 900000;
  service.watches.findBy = async () => [];
  service.remoteProblems = async () => [];
  const imported = [];
  service.importResult = async (_, __, row) => imported.push(row.id);
  await service.tick(Method.Codeforces);
  assert.deepEqual(imported, ["101"]);
  assert.equal(account.cursor, "1000");
  assert.equal(requestCount(), 0);
});

test("foreground latency counts one authorized, visible sample per saved result revision", async () => {
  const observations = [];
  const keys = new Set();
  const metrics = new RemoteJudgeMetricsService({
    histogram: () => ({ labels: (...labels) => ({ observe: seconds => observations.push({ labels, seconds }) }) })
  }, { getSharedClient: () => ({ set: async key => keys.has(key) ? null : (keys.add(key), "OK") }) });
  const { service } = workerFixture(null);
  service.metrics = metrics;
  const contest = { id: 2 };
  service.context = async () => ({ problem: problem(), contest });
  service.contests = { shouldHideNoiResult: async () => true };
  const stamp = Date.now() - 100;
  service.submissions = { findSubmissionById: async () => ({
    id: 3, status: Status.Accepted, submitterId: 1, problemId: 7, contestId: 2,
    remote: remote({ resultSavedAt: stamp })
  }) };
  const request = { submissionId: 3, revision: stamp };
  await service.recordVisibleResult({ id: 1 }, request);
  service.contests.shouldHideNoiResult = async () => false;
  await service.recordVisibleResult({ id: 4 }, request);
  await service.recordVisibleResult({ id: 1 }, { ...request, revision: stamp - 1 });
  assert.equal(observations.length, 0);
  await service.recordVisibleResult({ id: 1 }, request);
  await service.recordVisibleResult({ id: 1 }, request);
  assert.equal(observations.length, 1);
  assert.deepEqual(observations[0].labels, [Method.Codeforces, "save_to_foreground"]);
  assert.ok(observations[0].seconds >= 0.1);
});

test("CF submission clicks respect account retry backoff and shared cooldowns", async () => {
  for (const failure of [{ lastError: "REMOTE_UNAVAILABLE", failures: 1 }, { failures: 1 }]) {
    const { service, account } = submissionActivationFixture(failure);
    const retry = +account.nextSyncAt;
    await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
    assert.equal(+account.nextSyncAt, retry);
    assert.equal(account.lastError, failure.lastError);
    assert.equal(account.failures, failure.failures);
  }
  const { service, account } = submissionActivationFixture();
  service.provider.getCodeforcesCooldownMs = async () => 900000;
  const before = Date.now();
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  assert.ok(+account.nextSyncAt >= before + 900000);
});

test("only an explicit click on a submittable CF problem enables fast synchronization", async () => {
  for (const scenario of ["heartbeat", "atcoder", "disabled"]) {
    const { service, account } = submissionActivationFixture(
      scenario === "atcoder" ? { platform: Method.AtCoder } : {}
    );
    if (scenario === "disabled") service.problems.getProblemJudgeInfo = async () => [{}, false];
    const due = account.nextSyncAt;
    await service.activate(
      { id: 1 },
      { problemId: 7, ...(scenario === "heartbeat" ? {} : { submissionIntent: true }) }
    );
    assert.equal(account.nextSyncAt, due, scenario);
    assert.equal(account.codeforcesSyncState.submissionUntil, undefined, scenario);
  }
  const { service } = submissionActivationFixture();
  await assert.rejects(service.activate({ id: 1 }, { submissionIntent: true }), /PROBLEM_REQUIRED/);
});

test("a CF submission window polls empty results quickly, follows pending verdicts, then returns to idle polling", async () => {
  const { service, account } = submissionActivationFixture({ codeforcesSummaryVersion: 1 });
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  service.watches.findBy = async () => [];
  let pending = false;
  service.provider.getPage = async () => ({ submissions: [], cursor: "900", scan: null, more: false, pending });
  for (let i = 0; i < 3; i++) {
    account.nextSyncAt = new Date(0);
    const before = Date.now();
    await service.tick(Method.Codeforces);
    assert.ok(+account.nextSyncAt >= before + 10000);
    assert.ok(+account.nextSyncAt <= Date.now() + 10000);
    assert.equal(account.catchUpRequested, true);
    assert.equal(account.codeforcesSyncState.idlePolls, 0);
  }
  account.codeforcesSyncState.submissionUntil = Date.now() - 1;
  pending = true;
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.ok(+account.nextSyncAt <= Date.now() + 10000);
  assert.equal(account.catchUpRequested, true);
  pending = false;
  account.nextSyncAt = new Date(0);
  const before = Date.now();
  await service.tick(Method.Codeforces);
  assert.ok(+account.nextSyncAt >= before + 60000);
  assert.equal(account.codeforcesSyncState.submissionUntil, undefined);
});

test("fast CF synchronization defers a new history backfill until recent-submission tracking ends", async () => {
  const { service, account } = submissionActivationFixture({
    codeforcesSummaryVersion: 1,
    codeforcesSyncState: { historyRequested: true, nextHistoryAt: 0 }
  });
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  service.watches.findBy = async () => [];
  const cursors = [];
  service.provider.getPage = async current => {
    cursors.push(current.cursor);
    return { submissions: [], cursor: current.cursor, scan: null, more: false, pending: false };
  };
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(cursors, ["900"]);
  assert.equal(account.codeforcesSyncState.historyRequested, true);
  account.codeforcesSyncState.submissionUntil = Date.now() - 1;
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.equal(account.codeforcesSyncState.submissionUntil, undefined);
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(cursors, ["900", "900", "0"]);
  assert.equal(account.codeforcesSyncState.historyRequested, false);
});

test("a failed CF request during fast tracking still backs off instead of polling every ten seconds", async () => {
  const { service, account } = submissionActivationFixture({ codeforcesSummaryVersion: 1 });
  await service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
  account.nextSyncAt = new Date(0);
  const before = Date.now();
  await service.tick(Method.Codeforces);
  assert.equal(account.lastError, "REMOTE_UNAVAILABLE");
  assert.ok(+account.nextSyncAt >= before + 60000);
});

test("a CF submission click arriving during synchronization uses the completed worker's retry state", async () => {
  for (const fails of [false, true]) {
    const { service, account } = submissionActivationFixture({
      codeforcesSummaryVersion: 1,
      nextSyncAt: new Date(0),
      codeforcesSyncState: { idlePolls: 4 }
    });
    service.watches.findBy = async () => [];
    let started, finish, activated;
    const requestStarted = new Promise(resolve => {
      started = resolve;
    });
    const requestFinished = new Promise(resolve => {
      finish = resolve;
    });
    const clickActivated = new Promise(resolve => {
      activated = resolve;
    });
    const update = service.accounts.update;
    service.accounts.update = async (where, value) => {
      await update(where, value);
      if (value.catchUpVersion) activated();
    };
    service.provider.getPage = async () => {
      started();
      await requestFinished;
      if (fails) throw new Error("REMOTE_UNAVAILABLE");
      return { submissions: [], cursor: "900", scan: null, more: false, pending: false };
    };
    const sync = service.tick(Method.Codeforces);
    await requestStarted;
    const click = service.activate({ id: 1 }, { problemId: 7, submissionIntent: true });
    await clickActivated;
    const before = Date.now();
    finish();
    await Promise.all([sync, click]);
    assert.ok(account.codeforcesSyncState.submissionUntil > Date.now());
    if (fails) {
      assert.equal(account.lastError, "REMOTE_UNAVAILABLE");
      assert.equal(account.failures, 1);
      assert.ok(+account.nextSyncAt >= before + 60000);
    } else {
      assert.equal(account.failures, 0);
      assert.equal(account.codeforcesSyncState.idlePolls, 0);
      assert.ok(+account.nextSyncAt <= Date.now() + 5000);
    }
  }
});

test("idle accounts are excluded before any upstream query and paused sync never starts a request", async () => {
  const idle = workerFixture(null);
  await idle.service.tick(Method.Codeforces);
  assert.equal(idle.requestCount(), 0);
  assert.match(idle.filters[0], /activeUntil > :now/);
  const paused = workerFixture({ id: 1, nextSyncAt: new Date(0) });
  paused.service.configService.config.remoteJudge = { enabled: false };
  await paused.service.tick(Method.Codeforces);
  assert.equal(paused.requestCount(), 0);
});

test("upstream failure backs off without advancing the submission cursor", async () => {
  const account = { id: 1, userId: 1, nextSyncAt: new Date(0), cursor: "900", failures: 0 };
  const fixture = workerFixture(account);
  const start = Date.now();
  await fixture.service.tick(Method.Codeforces);
  assert.equal(account.cursor, "900");
  assert.equal(account.failures, 1);
  assert.equal(account.lastError, "REMOTE_UNAVAILABLE");
  assert.ok(+account.nextSyncAt >= start + 60000);
});

test("CF shared cooldown skips remote requests and selects only buffered imports", async () => {
  const account = { id: 1, cursor: "900", scan: { offset: 41, head: 1000 }, nextSyncAt: new Date(0), failures: 0 };
  const { service, updates, filters, requestCount } = workerFixture(account);
  service.provider.getCodeforcesCooldownMs = async () => 900000;
  await service.tick(Method.Codeforces);
  assert.equal(requestCount(), 0);
  assert.deepEqual(updates, []);
  assert.match(filters[0], /JSON_EXTRACT\(account.scan, '\$\.importCursor'\)/);
  assert.equal(account.scan.offset, 41);
});

test("CF rejection preserves pagination and schedules the account after the shared cooldown", async () => {
  const account = {
    id: 1,
    userId: 1,
    cursor: "900",
    scan: { offset: 41, head: 1000, bufferKey: "batch" },
    nextSyncAt: new Date(0),
    failures: 0
  };
  const { service } = workerFixture(account);
  let cooldown = 0;
  service.provider.getCodeforcesCooldownMs = async () => cooldown;
  service.provider.getPage = async () => {
    cooldown = 900000;
    throw new Error("REMOTE_VERIFICATION_REQUIRED");
  };
  const before = Date.now();
  await service.tick(Method.Codeforces);
  assert.equal(account.cursor, "900");
  assert.equal(account.scan.offset, 41);
  assert.equal(account.lastError, "REMOTE_VERIFICATION_REQUIRED");
  assert.equal(account.failures, 1);
  assert.ok(+account.nextSyncAt >= before + 900000);
});

test("unchanged CF results slow polling to five minutes and new or pending results reset it", async () => {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    cursor: "900",
    codeforcesSummaryVersion: 1,
    nextSyncAt: new Date(0),
    failures: 0
  };
  const { service } = workerFixture(account);
  service.watches = { findBy: async () => [] };
  let cursor = "900",
    pending = false;
  service.provider.getPage = async () => ({ submissions: [], cursor, scan: null, more: false, pending });
  for (const expected of [60000, 120000, 240000, 300000]) {
    account.nextSyncAt = new Date(0);
    const before = Date.now();
    await service.tick(Method.Codeforces);
    assert.ok(+account.nextSyncAt >= before + expected);
    assert.ok(+account.nextSyncAt <= Date.now() + expected);
  }
  cursor = "901";
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.equal(account.codeforcesSyncState.idlePolls, 0);
  assert.ok(+account.nextSyncAt <= Date.now() + 30000);
  pending = true;
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.equal(account.codeforcesSyncState.idlePolls, 0);
  assert.equal(account.catchUpRequested, true);
});

test("new-problem history requests wait for the rescan window and never restart an active batch", async () => {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    cursor: "900",
    codeforcesSummaryVersion: 1,
    nextSyncAt: new Date(0),
    failures: 0,
    codeforcesSyncState: { historyRequested: true, nextHistoryAt: Date.now() + 3600000 }
  };
  const { service } = workerFixture(account);
  service.watches = { findBy: async () => [] };
  const offsets = [];
  service.provider.getPage = async current => {
    offsets.push([current.cursor, current.scan?.offset]);
    return current.cursor === "0"
      ? {
          submissions: [],
          cursor: "0",
          scan: { offset: (current.scan?.offset || 1) + 20, head: 1000 },
          more: true,
          pending: false
        }
      : { submissions: [], cursor: current.cursor, scan: null, more: false, pending: false };
  };
  await service.tick(Method.Codeforces);
  assert.equal(account.cursor, "900");
  assert.equal(account.codeforcesSyncState.historyRequested, true);
  account.codeforcesSyncState.nextHistoryAt = Date.now() - 1;
  account.nextSyncAt = new Date(0);
  const before = Date.now();
  await service.tick(Method.Codeforces);
  assert.equal(account.cursor, "0");
  assert.equal(account.codeforcesSyncState.historyRequested, false);
  assert.ok(account.codeforcesSyncState.nextHistoryAt >= before + 6 * 3600000);
  assert.ok(+account.nextSyncAt >= before + 30000, "historical pages are spaced by at least 30 seconds");
  // A further activation during collection is retained without throwing away the offset.
  account.codeforcesSyncState.historyRequested = true;
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(offsets, [
    ["900", undefined],
    ["0", undefined],
    ["0", 21]
  ]);
  assert.equal(account.scan.offset, 41);
  assert.equal(account.codeforcesSyncState.historyRequested, true);
});

test("source recovery queues a delayed repair scan while preserving the current results cursor", async () => {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    cursor: "900",
    codeforcesSummaryVersion: 1,
    codeforcesSourceError: "REMOTE_CF_AUTH_FAILED",
    nextSyncAt: new Date(0),
    failures: 0
  };
  const { service } = workerFixture(account);
  service.watches = { findBy: async () => [] };
  service.provider.getPage = async current => {
    assert.equal(current.cursor, "900");
    return { submissions: [], cursor: "901", scan: null, more: false, pending: false };
  };
  const before = Date.now();
  await service.tick(Method.Codeforces);
  assert.equal(account.cursor, "901");
  assert.equal(account.codeforcesSourceError, null);
  assert.equal(account.codeforcesSyncState.historyRequested, true);
  assert.ok(account.codeforcesSyncState.nextHistoryAt >= before + 6 * 3600000);
});

test("the sync worker retains structured failures while clearing only the active error after recovery", async () => {
  const account = {
    id: 1,
    userId: 1,
    handle: "coder",
    platform: Method.AtCoder,
    nextSyncAt: new Date(0),
    cursor: "900",
    failures: 0
  };
  const { service } = workerFixture(account);
  const failures = [];
  const acquisition = { fetchedCount: 2, waitingForVerdict: true };
  account.resultAcquisition = acquisition;
  service.monitor = {
    startTask() {},
    setTaskPhase() {},
    finishTask() {},
    recordError: async (_, user, failure) => failures.push({ user, ...failure })
  };
  service.watches = { findBy: async () => [] };
  service.provider.getPage = async () => {
    throw Object.assign(new Error("REMOTE_PARSE_FAILED"), {
      details: { stage: "parse", reason: "MISSING_SUBMISSION_TABLE", contestId: "abc480", page: 1 }
    });
  };
  await service.tick(Method.AtCoder);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].details.contestId, "abc480");
  assert.equal(failures[0].error, "REMOTE_PARSE_FAILED");
  assert.equal(+failures[0].at, +account.lastErrorAt);
  assert.equal(+failures[0].retryAt, +account.nextSyncAt);
  assert.deepEqual(account.resultAcquisition, acquisition);
  service.provider.getPage = async () => ({
    submissions: [],
    cursor: "900",
    scan: null,
    more: false,
    pending: false,
    acquisition: { fetchedCount: 1, waitingForVerdict: false, retryingDetails: false }
  });
  account.nextSyncAt = new Date(0);
  await service.tick(Method.AtCoder);
  assert.equal(account.lastError, null);
  assert.equal(account.resultAcquisition.fetchedCount, 1);
  assert.equal(account.resultAcquisition.waitingForVerdict, false);
  assert.equal(failures.length, 1);
});

test("new source failures are retained once without repeating a carried-over cooldown error", async () => {
  const account = {
    id: 1,
    userId: 1,
    handle: "coder",
    platform: Method.Codeforces,
    codeforcesSummaryVersion: 1,
    nextSyncAt: new Date(0),
    cursor: "900",
    failures: 0
  };
  const { service } = workerFixture(account);
  const failures = [];
  service.monitor = {
    startTask() {},
    setTaskPhase() {},
    finishTask() {},
    recordError: async (_, __, failure) => failures.push(failure)
  };
  service.watches = { findBy: async () => [] };
  const sourceRetryAt = new Date(Date.now() + 300000);
  const sourceErrorDetails = {
    stage: "parse",
    request: {
      url: "https://codeforces.com/api/user.status?handle=coder&from=1&count=20&includeSources=true",
      command: "safe command"
    }
  };
  service.provider.getPage = async () => ({
    submissions: [],
    cursor: "900",
    scan: null,
    more: false,
    pending: false,
    sourceError: "REMOTE_CF_SOURCE_MISSING",
    sourceErrorDetails,
    sourceRetryAt
  });
  await service.tick(Method.Codeforces);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, "Source");
  assert.deepEqual(failures[0].details, sourceErrorDetails);
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.equal(failures.length, 1);
});

test("AtCoder pauses without a session and resumes immediately after one is configured", async () => {
  const account = { id: 1, userId: 1, nextSyncAt: new Date(0), cursor: "900", failures: 0, catchUpRequested: true };
  const { service, updates, requestCount } = workerFixture(account);
  service.provider.getAtcoderSessionContext = async accountId => ({ accountId, cooldownMs: 0 });
  await service.tick(Method.AtCoder);
  assert.equal(requestCount(), 0);
  assert.deepEqual(updates, []);
  assert.equal(+account.nextSyncAt, 0);
  assert.equal(account.lastSyncedAt, undefined);
  service.provider.getAtcoderSessionContext = async accountId => ({
    accountId,
    session: "private-session",
    cooldownMs: 0
  });
  service.watches = { findBy: async () => [] };
  service.provider.getPage = async (_, targets, context) => {
    assert.deepEqual(targets, []);
    assert.equal(context.accountId, account.id);
    assert.equal(context.session, "private-session");
    return { submissions: [], cursor: account.cursor, scan: null, more: false, pending: false };
  };
  await service.tick(Method.AtCoder);
  assert.ok(account.lastSyncedAt instanceof Date);
  assert.equal(account.lastError, null);
});

test("AtCoder account status does not claim third-party historical import is running", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  service.configService = { config: {} };
  service.accounts = {
    findBy: async () =>
      [Method.AtCoder, Method.Codeforces].map(platform => ({
        platform,
        cursor: "0",
        scan: null,
        catchUpRequested: true
      }))
  };
  const { accounts } = await service.list({ id: 1 });
  assert.equal(accounts[0].importingHistory, false);
  assert.equal(accounts[1].importingHistory, true);
});

test("failed or paused CF history scans do not claim import is running", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  service.configService = { config: {} };
  const account = { platform: Method.Codeforces, cursor: "0", scan: { offset: 101 }, catchUpRequested: true };
  service.accounts = { findBy: async () => [account] };
  assert.equal((await service.list({ id: 1 })).accounts[0].importingHistory, true);
  account.lastError = "REMOTE_UNAVAILABLE";
  assert.equal((await service.list({ id: 1 })).accounts[0].importingHistory, false);
  account.lastError = null;
  service.configService.config = { remoteJudge: { enabled: false } };
  assert.equal((await service.list({ id: 1 })).accounts[0].importingHistory, false);
});

test("direct sync only queries recent watched contests and commits its checkpoint after imports", async () => {
  const account = { id: 1, userId: 1, nextSyncAt: new Date(0), cursor: "900", failures: 0 };
  const { service } = workerFixture(account);
  const now = Date.now();
  service.watches = {
    findBy: async () => [
      { problemId: 7, startedAt: new Date(now - 60000), until: new Date(now + 60000) },
      { problemId: 8, startedAt: new Date(now - 90000), until: new Date(now + 60000) },
      { problemId: 9, startedAt: new Date(now - 3 * 86400000), until: new Date(now - 2 * 86400000) }
    ]
  };
  let repositoryReads = 0;
  service.connection = {
    getRepository: () => ({
      findBy: async where => {
        repositoryReads++;
        if (repositoryReads === 1) {
          assert.deepEqual(where.id.value, [7, 8]);
          return [
            { id: 7, remoteProblem: { contestId: "abc480" } },
            { id: 8, remoteProblem: { contestId: "abc480" } }
          ];
        }
        return [problem()];
      }
    })
  };
  const events = [];
  service.provider.getPage = async (_, liveTargets) => {
    assert.deepEqual(liveTargets, [{ contestId: "abc480" }]);
    return {
      submissions: [remote()],
      cursor: "950",
      scan: null,
      more: false,
      pending: false,
      acknowledge: async () => events.push("checkpoint")
    };
  };
  service.importResult = async () => events.push("import");
  await service.tick(Method.AtCoder);
  assert.deepEqual(events, ["import", "checkpoint"]);
  assert.equal(account.lastError, null);
  account.nextSyncAt = new Date(0);
  repositoryReads = 0;
  events.length = 0;
  service.importResult = async () => {
    throw new Error("write failed");
  };
  await service.tick(Method.AtCoder);
  assert.deepEqual(events, []);
  assert.equal(account.cursor, "950");
  assert.equal(account.failures, 1);
});

test("CF records across more than two pages allocate NSOJ IDs oldest first and resume after a failed import", async () => {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    handle: "coder",
    nextSyncAt: new Date(0),
    cursor: "0",
    scan: null,
    failures: 0
  };
  const allRows = Array.from({ length: 205 }, (_, i) => {
    const id = 205 - i;
    return remote({
      id: String(id),
      submittedAt: 1700000000 + Math.floor(id / 2),
      historical: true,
      sourceCode: `// ${id}`
    });
  });
  const buffer = importBufferFixture();
  const imported = submissionFixture();
  const offsets = [];
  let failOnce = true;
  const makeWorker = () => {
    const { service } = workerFixture(account);
    service.codeforcesImportBuffer = buffer.service;
    service.watches = { findBy: async () => [] };
    service.connection = { getRepository: () => ({ findBy: async () => [problem()] }) };
    service.provider.getPage = async current => {
      const offset = current.scan?.offset || 1;
      offsets.push(offset);
      const rows = allRows.slice(offset - 1, offset + 99);
      const more = offset + rows.length <= allRows.length;
      return {
        submissions: rows,
        cursor: more ? "0" : "205",
        more,
        pending: false,
        scan: more ? { offset: offset + rows.length, head: 205 } : null,
        sourceError: "REMOTE_CF_SOURCE_MISSING",
        sourceRetryAt: new Date(1700000000000)
      };
    };
    service.importResult = async (_, user, row) => {
      if (row.id === "6" && failOnce) {
        failOnce = false;
        throw new Error("interrupted import");
      }
      await imported.service.importRemoteSubmission(user, problem(), row);
    };
    return service;
  };
  // Collection is bounded to one upstream page per turn. Nothing is imported until the oldest page is known.
  await makeWorker().tick(Method.Codeforces);
  assert.equal(imported.stored.size, 0);
  assert.equal(buffer.stored.size, 100);
  account.nextSyncAt = new Date(0);
  await makeWorker().tick(Method.Codeforces);
  assert.equal(imported.stored.size, 0);
  assert.equal(buffer.stored.size, 200);
  account.nextSyncAt = new Date(0);
  await makeWorker().tick(Method.Codeforces);
  assert.equal(imported.stored.size, 5);
  assert.equal(buffer.stored.size, 205, "failed imports retain every staged record");
  assert.equal(account.cursor, "0");
  assert.equal(account.scan.importCursor, "205");
  // A new worker uses only persisted scan/buffer state, without requesting the upstream pages again.
  for (let i = 0; i < 3; i++) {
    account.nextSyncAt = new Date(0);
    await makeWorker().tick(Method.Codeforces);
  }
  assert.deepEqual(offsets, [1, 101, 201]);
  assert.deepEqual(
    [...imported.stored.values()].map(row => Number(row.remote.id)),
    Array.from({ length: 205 }, (_, i) => i + 1)
  );
  assert.equal(imported.counts.submissions, 205);
  assert.equal(imported.details.get(1).content.code, "// 1");
  assert.equal(buffer.stored.size, 0);
  assert.equal(account.scan, null);
  assert.equal(account.cursor, "205");
  assert.equal(account.codeforcesSourceError, "REMOTE_CF_SOURCE_MISSING");
});

test("multi-page CF collection only stages submissions for linked NSOJ problems", async () => {
  const account = { id: 1, userId: 1, platform: Method.Codeforces, nextSyncAt: new Date(0), cursor: "0", failures: 0 };
  const { service } = workerFixture(account);
  const buffer = importBufferFixture();
  service.codeforcesImportBuffer = buffer.service;
  service.watches = { findBy: async () => [] };
  service.connection = { getRepository: () => ({ findBy: async () => [problem()] }) };
  service.provider.getPage = async current =>
    current.scan?.offset === 101
      ? {
          submissions: [remote({ id: "1", submittedAt: 1699999999 })],
          cursor: "200",
          scan: null,
          more: false,
          pending: false
        }
      : {
          submissions: [
            remote({ id: "200" }),
            ...Array.from({ length: 99 }, (_, i) =>
              remote({ id: String(199 - i), contestId: "999", sourceCode: "unlinked-source" })
            )
          ],
          cursor: "0",
          scan: { offset: 101, head: 200 },
          more: true,
          pending: false
        };
  const imported = [];
  service.importResult = async (_, __, row) => imported.push(row.id);
  await service.tick(Method.Codeforces);
  assert.equal(buffer.stored.size, 1);
  assert.equal([...buffer.stored.values()][0].payload.id, "200");
  assert.doesNotMatch(JSON.stringify([...buffer.stored.values()]), /unlinked-source/);
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(imported, ["1", "200"]);
  assert.equal(buffer.stored.size, 0);
});

test("a failed collection write retries the same upstream page before importing any newer record", async () => {
  const account = { id: 1, userId: 1, platform: Method.Codeforces, nextSyncAt: new Date(0), cursor: "0", failures: 0 };
  const { service } = workerFixture(account);
  const buffer = importBufferFixture();
  const upsert = buffer.service.entries.upsert;
  let failOnce = true;
  buffer.service.entries.upsert = async row => {
    if (row.remoteId === "3" && failOnce) {
      failOnce = false;
      throw new Error("staging write interrupted");
    }
    await upsert(row);
  };
  service.codeforcesImportBuffer = buffer.service;
  service.watches = { findBy: async () => [] };
  service.connection = { getRepository: () => ({ findBy: async () => [problem()] }) };
  const offsets = [];
  service.provider.getPage = async current => {
    const offset = current.scan?.offset || 1;
    offsets.push(offset);
    return offset === 1
      ? {
          submissions: [remote({ id: "5" }), remote({ id: "4" })],
          cursor: "0",
          scan: { offset: 3, head: 5 },
          more: true,
          pending: false
        }
      : {
          submissions: [remote({ id: "3" }), remote({ id: "2" }), remote({ id: "1" })],
          cursor: "5",
          scan: null,
          more: false,
          pending: false
        };
  };
  const imported = [];
  service.importResult = async (_, __, row) => imported.push(row.id);
  await service.tick(Method.Codeforces);
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(imported, []);
  assert.equal(account.scan.offset, 3);
  assert.equal(account.cursor, "0");
  account.nextSyncAt = new Date(0);
  await service.tick(Method.Codeforces);
  assert.deepEqual(offsets, [1, 3, 3]);
  assert.deepEqual(imported, ["1", "2", "3", "4", "5"]);
  assert.equal(account.cursor, "5");
  assert.equal(buffer.stored.size, 0);
});

test("single-page CF imports use original time then numeric ID, while abandoned staging is cleared", async () => {
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    nextSyncAt: new Date(0),
    cursor: "0",
    failures: 0,
    scan: { offset: 101, head: 10 }
  };
  const { service } = workerFixture(account);
  const buffer = importBufferFixture();
  service.codeforcesImportBuffer = buffer.service;
  await buffer.service.stage(1, "old-batch", [remote()]);
  service.watches = { findBy: async () => [] };
  service.connection = { getRepository: () => ({ findBy: async () => [problem()] }) };
  service.provider.getPage = async current => {
    assert.equal(current.scan, null, "pre-update pagination restarts from the first page");
    return {
      submissions: [remote({ id: "10", submittedAt: 1700000001 }), remote({ id: "9" }), remote({ id: "8" })],
      cursor: "10",
      scan: null,
      more: false,
      pending: false
    };
  };
  const imported = [];
  service.importResult = async (_, __, row) => imported.push(row.id);
  await service.tick(Method.Codeforces);
  assert.deepEqual(imported, ["8", "9", "10"]);
  assert.equal(buffer.stored.size, 0);
  assert.equal(account.cursor, "10");
});

test("CF staging deduplicates overlapping pages, isolates accounts and only acknowledges successful pages", async () => {
  const { service, stored } = importBufferFixture();
  await service.stage(1, "old", [remote({ id: "999" })]);
  await service.stage(2, "other", [remote({ id: "999" })]);
  await service.stage(1, "batch", [remote({ id: "10" }), remote({ id: "2" })]);
  await service.stage(1, "batch", [
    remote({ id: "2", passedTestCount: 3 }),
    remote({ id: "1", submittedAt: 1699999999 })
  ]);
  const page = await service.read(1, "batch");
  assert.deepEqual(
    page.submissions.map(row => row.id),
    ["1", "2", "10"]
  );
  assert.equal(page.submissions[1].passedTestCount, 3);
  assert.equal(page.more, false);
  assert.equal(stored.size, 4);
  assert.equal((await service.read(1, "batch")).submissions.length, 3);
  await page.acknowledge();
  assert.equal(stored.size, 1);
  assert.equal((await service.read(2, "other")).submissions.length, 1);
});

test("ordinary visits request one catch-up without starting continuous tracking", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  const account = {
    id: 1,
    userId: 1,
    platform: Method.Codeforces,
    cursor: "900",
    catchUpVersion: 0,
    activeUntil: new Date(0),
    nextSyncAt: new Date(Date.now() + 60000)
  };
  const activeUntil = account.activeUntil,
    nextSyncAt = account.nextSyncAt;
  service.configService = { config: {} };
  service.accounts = {
    findBy: async () => [account],
    update: async (_, value) => {
      const { catchUpVersion, ...rest } = value;
      Object.assign(account, rest);
      if (catchUpVersion) account.catchUpVersion++;
    }
  };
  await service.activate({ id: 1 }, {});
  assert.equal(account.catchUpRequested, true);
  assert.equal(account.catchUpVersion, 1);
  assert.equal(account.activeUntil, activeUntil);
  assert.equal(account.nextSyncAt, nextSyncAt);
});

test("one-shot sync stops after success but retains a new request arriving during the upstream call", async () => {
  for (const newRequest of [false, true]) {
    const account = {
      id: 1,
      userId: 1,
      nextSyncAt: new Date(0),
      cursor: "900",
      failures: 0,
      catchUpRequested: true,
      catchUpVersion: 0,
      activeUntil: new Date(0)
    };
    const { service } = workerFixture(account);
    service.accounts.findOneBy = async () => structuredClone(account);
    service.accounts.update = async (_, value) => {
      const resolved = { ...value };
      if (typeof value.catchUpRequested === "function") {
        const expectedVersion = Number(value.catchUpRequested().match(/catchUpVersion = (\d+)/)[1]);
        resolved.catchUpRequested = account.catchUpVersion !== expectedVersion;
      }
      Object.assign(account, resolved);
    };
    service.watches = { findBy: async () => [] };
    service.provider.getPage = async () => {
      if (newRequest) account.catchUpVersion++;
      return { submissions: [], cursor: "950", scan: null, more: false, pending: false };
    };
    await service.tick(Method.Codeforces);
    assert.equal(account.catchUpRequested, newRequest);
    assert.equal(account.cursor, "950");
    assert.equal(+account.activeUntil, 0);
  }
});

test("remote language normalization keeps existing language filters useful", () => {
  assert.equal(remoteCodeLanguage("GNU C++23 (64)"), "cpp");
  assert.equal(remoteCodeLanguage("C (GCC 12.2)"), "c");
  assert.equal(remoteCodeLanguage("PyPy 3.10"), "python");
  assert.equal(remoteCodeLanguage("C# 12 (.NET 8)"), "csharp");
  assert.equal(remoteCodeLanguage("Java 21"), "java");
  assert.equal(remoteCodeLanguage("JavaScript (Node.js 22)"), null);
});

test("switching contest pages retains closed context intervals for delayed results", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  service.provider = { getCodeforcesCooldownMs: async () => 0 };
  const account = { id: 1, userId: 1, platform: Method.Codeforces, cursor: "0" };
  const stored = [];
  let contestId = 20;
  service.lockService = locks();
  service.configService = { config: {} };
  service.context = async () => ({
    problem: problem(),
    contest: { id: contestId, endTime: new Date(Date.now() + 60000) }
  });
  service.contests = { isRunning: () => true };
  service.problems = { getProblemJudgeInfo: async () => [{}, true] };
  service.accounts = {
    findOneBy: async () => account,
    findBy: async () => [account],
    update: async (_, value) => Object.assign(account, value)
  };
  service.watches = {
    findOne: async () => stored.at(-1),
    create: value => value,
    save: async value => {
      stored.push({ id: stored.length + 1, ...value });
    },
    update: async (where, value) =>
      Object.assign(
        stored.find(row => row.id === where.id),
        value
      )
  };
  await service.activate({ id: 1 }, { problemId: 7, contestId: 20, contestProblemIndex: 1 });
  contestId = 21;
  await service.activate({ id: 1 }, { problemId: 7, contestId: 21, contestProblemIndex: 1 });
  contestId = 20;
  await service.activate({ id: 1 }, { problemId: 7, contestId: 20, contestProblemIndex: 1 });
  assert.deepEqual(
    stored.map(row => row.contestId),
    [20, 21, 20]
  );
  assert.ok(stored[0].until <= stored[1].startedAt);
  assert.ok(stored[1].until <= stored[2].startedAt);
});

test("delayed submissions are routed by their original context interval", async () => {
  const service = Object.create(RemoteJudgeService.prototype);
  const imported = [];
  service.problems = {
    lockProblemById: async (_, __, callback) => callback(problem()),
    getProblemJudgeInfo: async () => [{}, true],
    userHasPermission: async () => true
  };
  service.contests = {
    getContestAccessRestriction: async () => [],
    findContestById: async id => ({ id, problemIds: [7] }),
    userHasPermission: async () => true,
    getSubmissionPhase: () => "official"
  };
  service.submissions = { importRemoteSubmission: async (_, __, ___, context) => imported.push(context.id) };
  const account = { platform: Method.Codeforces, handle: "coder", verifiedAt: new Date(1690000000000) };
  const watches = [20, 21, 20].map((contestId, index) => ({
    id: index + 1,
    problemId: 7,
    contestId,
    contestProblemIndex: 1,
    startedAt: new Date((1700000000 + index * 100) * 1000),
    until: new Date((1700000100 + index * 100) * 1000)
  }));
  for (const submittedAt of [1700000050, 1700000150, 1700000250])
    await service.importResult(account, { id: 1 }, remote({ submittedAt }), [problem()], watches);
  assert.deepEqual(imported, [20, 21, 20]);
});

test("database metadata keeps existing problems local and remote submission keys nullable and unique", async () => {
  const { DataSource } = require("typeorm");
  const dataSource = new DataSource({
    type: "mysql",
    database: "nsoj_metadata_test",
    entities: [path.resolve(__dirname, "../dist/**/*.entity.js")]
  });
  // Builds and validates entity metadata without opening a database connection or synchronizing a schema.
  await dataSource.buildMetadatas();
  const problems = dataSource.getMetadata(ProblemEntity);
  assert.equal(problems.findColumnWithPropertyName("submissionMethod").default, Method.Local);
  assert.equal(problems.findColumnWithPropertyName("remoteProblemKey").isNullable, true);
  const submissions = dataSource.getMetadata(SubmissionEntity);
  assert.equal(submissions.findColumnWithPropertyName("remoteKey").isNullable, true);
  assert.equal(submissions.findColumnWithPropertyName("remote").type, "json");
  for (const name of ["remoteSourceStatus", "remoteSourceNextAttemptAt", "remoteSourceFailures", "remoteSourceError"])
    assert.equal(
      submissions.findColumnWithPropertyName(name),
      undefined,
      "source queue must reuse existing JSON without new columns"
    );

  assert.ok(
    submissions.indices.some(
      index => index.isUnique && index.columns.some(column => column.propertyName === "remoteKey")
    )
  );
  assert.ok(
    dataSource
      .getMetadata(RemoteAccountEntity)
      .indices.some(
        index => index.isUnique && index.columns.map(column => column.propertyName).join(",") === "platform,handleKey"
      )
  );
  assert.equal(dataSource.getMetadata(RemoteWatchEntity).foreignKeys.length, 2);
  const buffer = dataSource.getMetadata(CodeforcesImportBufferEntity);
  assert.equal(buffer.findColumnWithPropertyName("payload").isSelect, false);
  assert.equal(buffer.foreignKeys[0].onDelete, "CASCADE");
  assert.equal(buffer.findColumnWithPropertyName("remoteId").type, "bigint");
  const checkpoints = dataSource.getMetadata(AtcoderSubmissionStateEntity);
  assert.deepEqual(checkpoints.primaryColumns.map(column => column.propertyName), ["accountId", "contestId", "submissionId"]);
  assert.equal(checkpoints.foreignKeys[0].onDelete, "CASCADE");
  assert.equal(dataSource.getMetadata(RemoteSubmissionCompletionEntity).foreignKeys[0].onDelete, "CASCADE");
});

test("AtCoder shared cooldown leaves other due accounts unchanged and resumes after the pause", async () => {
  const account = { id: 1, userId: 1, nextSyncAt: new Date(0), cursor: "900", failures: 0, catchUpRequested: true };
  const { service, updates, requestCount } = workerFixture(account);
  service.provider.getAtcoderSessionContext = async accountId => ({
    accountId,
    session: "private-session",
    cooldownMs: 60000
  });
  await service.tick(Method.AtCoder);
  assert.equal(requestCount(), 0);
  assert.equal(updates.length, 1);
  assert.ok(+account.nextSyncAt > Date.now());
  account.nextSyncAt = new Date(0);
  updates.length = 0;
  assert.equal(account.failures, 0);
  service.provider.getAtcoderSessionContext = async accountId => ({
    accountId,
    session: "private-session",
    cooldownMs: 0
  });
  service.watches = { findBy: async () => [] };
  service.provider.getPage = async () => {
    throw new Error("REMOTE_COOLDOWN");
  };
  await service.tick(Method.AtCoder);
  assert.deepEqual(updates, [], "a pause beginning during a queued request must not penalize this account");
  service.provider.getPage = async () => ({
    submissions: [],
    cursor: account.cursor,
    scan: null,
    more: false,
    pending: false
  });
  await service.tick(Method.AtCoder);
  assert.ok(account.lastSyncedAt instanceof Date);
});
