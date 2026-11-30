import { createHash, randomUUID } from "crypto";
import { Readable } from "stream";
import { buffer } from "stream/consumers";

import { Injectable, NotFoundException, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager, In, IsNull } from "typeorm";

import { JudgeQueueService, JudgeTask, JudgeTaskPriorityType, JudgeTaskType } from "@/judge/judge-queue.service";
import { FileService } from "@/file/file.service";
import { logger } from "@/logger";
import { ProblemEntity } from "@/problem/problem.entity";
import { ProblemService } from "@/problem/problem.service";
import { LockService } from "@/redis/lock.service";
import { SubmissionDetailEntity } from "@/submission/submission-detail.entity";
import { SubmissionProgress, SubmissionProgressType } from "@/submission/submission-progress.interface";
import { SubmissionStatus } from "@/submission/submission-status.enum";
import { SubmissionEntity } from "@/submission/submission.entity";
import { SubmissionService, SubmissionTaskExtraInfo } from "@/submission/submission.service";

import { ExtraTestBatchEntity, ExtraTestEntity } from "./extra-test.entity";
import {
  ExtraTestDispatcher,
  ExtraTestPlan,
  extraTestLock,
  isExtraTestProblem,
  isExtraTestSubmission
} from "./extra-test.types";
import { HackAttemptEntity, ProblemHackProfileEntity } from "./hack.entity";

const LEASE_MS = 60_000;
const DEADLINE_MS = 15 * 60_000;
const MAX_RUNS = 3;

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type OrdinaryData = Omit<SubmissionTaskExtraInfo, "submissionContent" | "file" | "extraTests">;

function ordinaryRevision(data: OrdinaryData) {
  return hash([data.judgeInfo, data.samples, Object.entries(data.testData).sort()]);
}

function configurationHash(data: OrdinaryData, profile: ProblemHackProfileEntity) {
  return profile?.enabled && profile.extraTestsEnabled && data.judgeInfo
    ? hash([ordinaryRevision(data), profile.validator, profile.reference])
    : null;
}

@Injectable()
export class ExtraTestService implements ExtraTestDispatcher, OnModuleInit, OnModuleDestroy {
  private maintenanceCursor = 0;

  private maintenanceTimer: ReturnType<typeof setInterval>;

  private maintaining = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly problems: ProblemService,
    private readonly submissions: SubmissionService,
    private readonly locks: LockService,
    private readonly queue: JudgeQueueService,
    private readonly files: FileService
  ) {}

  onModuleInit() {
    this.queue.extraTestDispatcher = this;
    this.maintenanceTimer = setInterval(() => {
      if (this.maintaining) return;
      this.maintaining = true;
      this.maintain()
        .catch(error => logger.warn(`Extra Tests maintenance failed: ${error.message}`))
        .finally(() => (this.maintaining = false));
    }, 5000);
    this.maintenanceTimer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.maintenanceTimer);
    if (this.queue.extraTestDispatcher === this) this.queue.extraTestDispatcher = undefined;
  }

  private batches(manager: EntityManager = this.db.manager) {
    return manager.getRepository(ExtraTestBatchEntity);
  }

  async sourceConfig(problem: ProblemEntity, submission: SubmissionEntity, profile: ProblemHackProfileEntity) {
    if (!profile.extraTestsEnabled || !isExtraTestSubmission(problem, submission)) return null;
    return configurationHash(await this.submissions.getOrdinaryJudgeData(problem), profile);
  }

  async syncProfile(manager: EntityManager, problemId: number) {
    const batch = await this.batches(manager).findOneBy({ problemId });
    if (!batch) return;
    const problem = await this.problems.findProblemById(problemId);
    const profile = await manager.findOneBy(ProblemHackProfileEntity, { problemId });
    await this.syncConfiguration(manager, batch, problem, profile);
  }

  private async syncConfiguration(
    manager: EntityManager,
    batch: ExtraTestBatchEntity,
    problem: ProblemEntity,
    profile: ProblemHackProfileEntity,
    data?: OrdinaryData
  ) {
    const local = isExtraTestProblem(problem);
    const config =
      local && profile?.enabled && profile.extraTestsEnabled
        ? configurationHash(data ?? (await this.submissions.getOrdinaryJudgeData(problem)), profile)
        : null;
    if (config === batch.configHash) return;
    const active =
      config &&
      (await manager.countBy(ExtraTestEntity, {
        problemId: batch.problemId,
        configHash: config,
        removedAt: IsNull()
      }));
    const next = active ? config : null;
    if (batch.configHash !== next) await this.resetBatch(manager, batch.problemId, next, batch);
  }

  private clearLease(batch: ExtraTestBatchEntity) {
    batch.taskId = null;
    batch.worker = null;
    batch.leaseUntil = null;
    batch.deadline = null;
  }

  private async resetBatch(
    manager: EntityManager,
    problemId: number,
    configHash: string,
    batch?: ExtraTestBatchEntity
  ) {
    const repository = this.batches(manager);
    const current = batch ?? (await repository.findOneBy({ problemId })) ?? repository.create({ problemId });
    const last = await manager.findOne(SubmissionEntity, {
      where: { problemId, contestId: IsNull(), remoteKey: IsNull(), remote: IsNull() },
      order: { id: "DESC" },
      select: ["id"]
    });
    this.clearLease(current);
    Object.assign(current, {
      version: randomUUID(),
      configHash,
      cursor: 0,
      lastSubmissionId: last?.id ?? 0,
      failures: 0,
      targetId: null,
      targetRevision: null,
      runs: 0
    });
    return await repository.save(current);
  }

  async promote(manager: EntityManager, problem: ProblemEntity, target: SubmissionEntity, row: HackAttemptEntity) {
    if (!row.extraTestsConfigHash || !isExtraTestSubmission(problem, target)) return null;
    const profile = await manager.findOneBy(ProblemHackProfileEntity, { problemId: problem.id });
    if (!profile?.enabled || !profile.extraTestsEnabled) return null;
    const data = await this.submissions.getOrdinaryJudgeData(problem);
    const configHash = configurationHash(data, profile);
    if (configHash !== row.extraTestsConfigHash) return null;

    const key = { problemId: problem.id, configHash, inputHash: row.inputHash };
    let test = await manager.findOneBy(ExtraTestEntity, { ...key, removedAt: IsNull() });
    let batch = await this.batches(manager).findOneBy({ problemId: problem.id });
    if (!test) {
      test = await manager.save(ExtraTestEntity, {
        ...key,
        sourceHackId: row.id,
        removedAt: null
      });
      batch = await this.resetBatch(manager, problem.id, configHash, batch);
    } else if (batch?.configHash !== configHash) {
      batch = await this.resetBatch(manager, problem.id, configHash, batch);
    }
    row.extraTestCaseId = test.id;
    return { id: test.id, version: batch.version, baseRevision: ordinaryRevision(data) };
  }

  async list(problemId: number, before?: number) {
    const query = this.db
      .getRepository(ExtraTestEntity)
      .createQueryBuilder("test")
      .where("test.problemId = :problemId AND test.removedAt IS NULL", { problemId });
    if (before) query.andWhere("test.id < :before", { before });
    const batch = await this.batches().findOneBy({ problemId });
    const tests = await query.orderBy("test.id", "DESC").take(25).getMany();
    const sources = await this.db.getRepository(HackAttemptEntity).find({
      where: { id: In(tests.map(test => test.sourceHackId)) },
      select: ["id", "targetSubmissionId"]
    });
    const sourceSubmissions = new Map(sources.map(source => [source.id, source.targetSubmissionId]));
    return {
      tests: tests.map(test => ({
        id: test.id,
        sourceHackId: test.sourceHackId,
        sourceSubmissionId: sourceSubmissions.get(test.sourceHackId),
        active: test.configHash === batch?.configHash
      })),
      rejudging: !!batch && batch.cursor < batch.lastSubmissionId,
      failures: batch?.failures ?? 0
    };
  }

  async remove(manager: EntityManager, problemId: number, id: number, revokedBy: number, revokeReason: string) {
    const test = await manager.findOneBy(ExtraTestEntity, { problemId, id });
    if (!test) throw new NotFoundException();
    if (test.removedAt) return;
    const revokedAt = new Date();
    await manager.update(ExtraTestEntity, id, { removedAt: revokedAt });
    await manager.update(
      HackAttemptEntity,
      { extraTestCaseId: id, revokedAt: IsNull() },
      {
        revokedAt,
        revokedBy,
        revokeReason
      }
    );
    const batch = await this.batches(manager).findOneBy({ problemId });
    if (batch?.configHash === test.configHash) {
      const remaining = await manager.countBy(ExtraTestEntity, {
        problemId,
        configHash: batch.configHash,
        removedAt: IsNull()
      });
      await this.resetBatch(manager, problemId, remaining ? batch.configHash : null, batch);
    }
  }

  async currentVersion(problemId: number, manager?: EntityManager) {
    let batch = await this.batches(manager).findOneBy({ problemId });
    if (batch?.configHash && !manager) {
      await this.db.transaction(tx => this.syncProfile(tx, problemId));
      batch = await this.batches().findOneBy({ problemId });
    }
    return batch?.configHash ? batch.version : undefined;
  }

  async watchesSubmission(problem: ProblemEntity, submission: SubmissionEntity) {
    if (!isExtraTestSubmission(problem, submission)) return false;
    if (submission.extraTestsRevision) return true;
    return !!(await this.db.getRepository(ProblemHackProfileEntity).countBy({
      problemId: problem.id,
      enabled: true,
      extraTestsEnabled: true
    }));
  }

  private async makePlan(batch: ExtraTestBatchEntity, data: OrdinaryData): Promise<ExtraTestPlan> {
    const rows = batch.configHash
      ? await this.db.getRepository(ExtraTestEntity).find({
          where: { problemId: batch.problemId, configHash: batch.configHash, removedAt: IsNull() },
          order: { id: "ASC" },
          select: ["id"]
        })
      : [];
    return {
      version: batch.version,
      baseRevision: ordinaryRevision(data),
      caseIds: rows.map(row => row.id),
      reportTestcaseDetails: true
    };
  }

  async forSubmission(problem: ProblemEntity, submission: SubmissionEntity, taskInfo: SubmissionTaskExtraInfo) {
    if (!isExtraTestSubmission(problem, submission)) return undefined;
    return await this.locks.lock(extraTestLock(problem.id), async () => {
      let batch = await this.batches().findOneBy({ problemId: problem.id });
      if (!batch) return undefined;
      const profile = await this.db.manager.findOneBy(ProblemHackProfileEntity, { problemId: problem.id });
      if (batch.configHash !== configurationHash(taskInfo, profile)) {
        await this.db.transaction(manager => this.syncConfiguration(manager, batch, problem, profile, taskInfo));
        batch = await this.batches().findOneBy({ problemId: problem.id });
      }
      return batch.configHash ? await this.makePlan(batch, taskInfo) : undefined;
    });
  }

  async openAttemptFile(row: HackAttemptEntity, kind: "input" | "output") {
    const key = kind === "input" ? row.inputObject : row.outputObject;
    if (key) return await this.files.getHackFile(key);
    const legacy =
      row[kind] ??
      (
        await this.db
          .getRepository(HackAttemptEntity)
          .createQueryBuilder("hack")
          .addSelect(`hack.${kind}`)
          .where("hack.id = :id", { id: row.id })
          .getOne()
      )?.[kind];
    if (!legacy) throw new NotFoundException();
    return Readable.from([legacy]);
  }

  private extraTestQuery(id: number) {
    return this.db.getRepository(ExtraTestEntity).createQueryBuilder("test").where("test.id = :id", { id });
  }

  async openExtraTestFile(id: number, kind: "input" | "output", problemId: number) {
    const test = await this.extraTestQuery(id)
      .addSelect(`test.${kind}`)
      .andWhere("test.problemId = :problemId AND test.removedAt IS NULL", { problemId })
      .getOne();
    if (!test) throw new NotFoundException();
    if (test[kind]) return Readable.from([test[kind]]);
    const row = await this.db.getRepository(HackAttemptEntity).findOneBy({ id: test.sourceHackId });
    if (!row) throw new NotFoundException();
    return await this.openAttemptFile(row, kind);
  }

  async getCase(id: number) {
    const test = await this.extraTestQuery(id).addSelect(["test.input", "test.output"]).getOne();
    if (!test) return null;
    if (test.input && test.output) return { input: test.input, output: test.output };
    const source = await this.db.getRepository(HackAttemptEntity).findOneBy({ id: test.sourceHackId });
    if (!source) return null;
    try {
      const [input, output] = await Promise.all([
        this.openAttemptFile(source, "input").then(buffer),
        this.openAttemptFile(source, "output").then(buffer)
      ]);
      return { input, output };
    } catch {
      logger.warn("Extra Test materials could not be loaded for judging.");
      return null;
    }
  }

  async cleanRemoved(cutoff: Date) {
    await this.db
      .getRepository(ExtraTestEntity)
      .createQueryBuilder()
      .update()
      .set({ input: null, output: null })
      .where("removedAt < :cutoff AND input IS NOT NULL", { cutoff })
      .execute();
  }

  async reconcileRestoredAccepted(manager: EntityManager, submission: SubmissionEntity) {
    if (
      submission.status !== SubmissionStatus.Accepted ||
      submission.contestId ||
      submission.remote ||
      submission.remoteKey
    )
      return;
    const batch = await this.batches(manager).findOneBy({ problemId: submission.problemId });
    if (!batch?.configHash || batch.version === submission.extraTestsRevision) return;

    batch.lastSubmissionId = Math.max(batch.lastSubmissionId, submission.id);
    if (batch.cursor >= submission.id || batch.targetId > submission.id) {
      batch.cursor = Math.min(batch.cursor, submission.id - 1);
      batch.targetId = null;
      batch.targetRevision = null;
      batch.runs = 0;
      this.clearLease(batch);
    }
    await this.batches(manager).save(batch);
  }

  private advance(batch: ExtraTestBatchEntity, failed = false) {
    if (failed) {
      batch.failures++;
      logger.warn(`Extra Tests rejudge exhausted its retries for submission ${batch.targetId}`);
    }
    batch.cursor = batch.targetId ?? batch.lastSubmissionId;
    batch.targetId = null;
    batch.targetRevision = null;
    batch.runs = 0;
    this.clearLease(batch);
  }

  async claim(worker: string) {
    return await this.locks.lock("ExtraTestsClaim", async () => {
      const now = new Date();
      const running = await this.batches()
        .createQueryBuilder("batch")
        .where("batch.leaseUntil > :now", { now })
        .getCount();
      if (running) return null;
      const next = await this.batches()
        .createQueryBuilder("batch")
        .where("batch.cursor < batch.lastSubmissionId AND batch.refreshSubmissionId IS NULL")
        .andWhere("(batch.leaseUntil IS NULL OR batch.leaseUntil <= :now)", { now })
        .orderBy("batch.problemId", "ASC")
        .getOne();
      if (!next) return null;
      return await this.problems.lockProblemById(next.problemId, "Read", async problem => {
        if (!problem) return null;
        return await this.locks.lock(extraTestLock(problem.id), async () => await this.claimNext(worker, problem, now));
      });
    });
  }

  private async claimNext(worker: string, problem: ProblemEntity, now: Date) {
    const batch = await this.batches().findOneBy({ problemId: problem.id });
    if (!batch || batch.cursor >= batch.lastSubmissionId || batch.refreshSubmissionId) return null;
    if (batch.runs >= MAX_RUNS) {
      this.advance(batch, true);
      await this.batches().save(batch);
      return null;
    }
    const candidates = this.db
      .getRepository(SubmissionEntity)
      .createQueryBuilder("submission")
      .where(
        "submission.problemId = :id AND submission.contestId IS NULL AND submission.remoteKey IS NULL AND submission.remote IS NULL",
        { id: problem.id }
      )
      .andWhere("submission.id > :after AND submission.id <= :end", {
        after: batch.cursor,
        end: batch.lastSubmissionId
      })
      .andWhere("(submission.extraTestsRevision IS NULL OR submission.extraTestsRevision <> :version)", {
        version: batch.version
      })
      .orderBy("submission.id", "ASC");
    const deducted = "(submission.extraTestsRevision IS NOT NULL AND submission.score = 97)";
    if (batch.configHash)
      candidates.andWhere(`(submission.status = :accepted OR ${deducted})`, { accepted: SubmissionStatus.Accepted });
    else candidates.andWhere(deducted);
    const target = await candidates.getOne();
    if (!target) {
      this.advance(batch);
      await this.batches().save(batch);
      return null;
    }
    if (!isExtraTestSubmission(problem, target)) {
      batch.targetId = null;
      this.advance(batch);
      await this.batches().save(batch);
      return null;
    }
    const detail = await this.submissions.getSubmissionDetail(target);
    const data = await this.submissions.buildSubmissionTaskInfo(problem, detail);
    const profile = await this.db.manager.findOneBy(ProblemHackProfileEntity, { problemId: problem.id });
    if (batch.configHash && batch.configHash !== configurationHash(data, profile)) {
      await this.db.transaction(manager => this.syncConfiguration(manager, batch, problem, profile, data));
      return null;
    }
    const plan = await this.makePlan(batch, data);
    plan.replayBase =
      detail.result?.extraTests?.baseRevision === plan.baseRevision &&
      detail.result.extraTests.ordinaryStatus === SubmissionStatus.Accepted;
    data.extraTests = plan;
    if (batch.targetId !== target.id || batch.targetRevision !== target.judgeResultRevision) batch.runs = 0;
    Object.assign(batch, {
      targetId: target.id,
      targetRevision: target.judgeResultRevision,
      taskId: randomUUID(),
      worker,
      leaseUntil: new Date(+now + LEASE_MS),
      deadline: new Date(+now + DEADLINE_MS),
      runs: batch.runs + 1
    });
    await this.batches().save(batch);
    return new JudgeTask(batch.taskId, JudgeTaskType.Submission, JudgeTaskPriorityType.Low, 0, data);
  }

  async heartbeat(worker: string, taskId: string) {
    const now = new Date();
    const update = await this.batches()
      .createQueryBuilder()
      .update()
      .set({ leaseUntil: () => "LEAST(deadline, :until)" })
      .where("worker = :worker AND taskId = :taskId AND leaseUntil > :now AND deadline > :now", { worker, taskId, now })
      .setParameter("until", new Date(+now + LEASE_MS))
      .execute();
    return update.affected === 1;
  }

  async finish(worker: string, taskId: string, progress: SubmissionProgress) {
    if (progress?.progressType !== SubmissionProgressType.Finished) return false;
    const initial = await this.batches().findOneBy({ worker, taskId });
    if (!initial) return false;
    const target = await this.submissions.findSubmissionById(initial.targetId);
    const commit = async (current?: SubmissionEntity) =>
      await this.locks.lock(extraTestLock(initial.problemId), async () => {
        const save = () =>
          this.db.transaction(async manager => {
            const repository = this.batches(manager);
            if (current) await this.syncProfile(manager, initial.problemId);
            const batch = await repository.findOneBy({ worker, taskId });
            if (!batch || +batch.leaseUntil <= Date.now()) return false;
            if (!current || current.taskId || current.judgeResultRevision !== batch.targetRevision) {
              this.clearLease(batch);
              if (!current || current.taskId || current.extraTestsRevision === batch.version) this.advance(batch);
              else batch.runs = 0;
              await repository.save(batch);
              return true;
            }
            if (
              progress.extraTests?.version !== batch.version ||
              ![
                SubmissionStatus.Accepted,
                SubmissionStatus.PartiallyCorrect,
                SubmissionStatus.WrongAnswer,
                SubmissionStatus.RuntimeError,
                SubmissionStatus.FileError,
                SubmissionStatus.TimeLimitExceeded,
                SubmissionStatus.MemoryLimitExceeded,
                SubmissionStatus.OutputLimitExceeded
              ].includes(progress.status)
            ) {
              if (batch.runs >= MAX_RUNS) this.advance(batch, true);
              else this.clearLease(batch);
              await repository.save(batch);
              return true;
            }
            const detail = await manager.findOneByOrFail(SubmissionDetailEntity, { submissionId: current.id });
            const replayBase =
              !progress.subtasks && detail.result?.extraTests?.baseRevision === progress.extraTests.baseRevision;
            let result = progress;
            if (replayBase) {
              const testcaseResult = { ...detail.result.testcaseResult };
              for (const { testcaseHash } of Object.values(detail.result.extraTests?.testcaseDetails ?? {}))
                delete testcaseResult[testcaseHash];
              result = {
                ...detail.result,
                status: progress.status,
                score: progress.score,
                extraTests: progress.extraTests,
                testcaseResult: { ...testcaseResult, ...progress.testcaseResult }
              };
            }
            await this.submissions.storeHackResult(manager, current, result, !replayBase);
            this.advance(batch);
            batch.refreshSubmissionId = current.id;
            await repository.save(batch);
            return true;
          });
        const committed = current
          ? await this.locks.lock(`finishAcceptedSubmission_${current.submitterId}_${current.problemId}`, save)
          : await save();
        if (committed) await this.flushRefresh(initial.problemId);
        return committed;
      });
    return target ? await this.submissions.lockSubmission(target, true, current => commit(current)) : await commit();
  }

  private async flushRefresh(problemId: number) {
    const batch = await this.batches().findOneBy({ problemId });
    if (!batch?.refreshSubmissionId) return;
    await this.submissions.refreshHackResult(batch.refreshSubmissionId);
    await this.batches().update(problemId, { refreshSubmissionId: null });
  }

  private async maintain() {
    const next = await this.batches()
      .createQueryBuilder("batch")
      .where("batch.problemId > :id", {
        id: this.maintenanceCursor
      })
      .orderBy("batch.problemId", "ASC")
      .getOne();
    this.maintenanceCursor = next?.problemId ?? 0;
    if (!next) return;
    await this.problems.lockProblemById(next.problemId, "Read", async problem => {
      if (!problem) return;
      await this.locks.lock(extraTestLock(problem.id), async () => {
        await this.db.transaction(manager => this.syncProfile(manager, problem.id));
        await this.flushRefresh(problem.id);
      });
    });
  }
}
