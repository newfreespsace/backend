import {
  BadRequestException,
  ConflictException,
  Injectable,
  Inject,
  OnModuleDestroy,
  OnModuleInit,
  forwardRef
} from "@nestjs/common";
import { InjectRepository, InjectDataSource } from "@nestjs/typeorm";

import { Repository, DataSource, EntityManager, LessThanOrEqual, QueryBuilder, Brackets, IsNull } from "typeorm";
import { ValidationError } from "class-validator";
import { v4 as uuid } from "uuid";
import moment from "moment-timezone";

import { remoteCodeLanguage, RemoteSubmissionInfo, SubmissionMethod } from "@/remote-judge/remote-judge.types";
import { scheduleAtcoderSource } from "@/remote-judge/atcoder-policy";

import { makeRemoteSourceContent, validRemoteSource } from "@/remote-judge/remote-source";

import { logger } from "@/logger";
import { ProblemPermissionType, ProblemService } from "@/problem/problem.service";
import { UserEntity } from "@/user/user.entity";
import { ProblemEntity, ProblemType } from "@/problem/problem.entity";
import {
  JudgeQueueService,
  JudgeTaskType,
  JudgeTaskPriorityType,
  JudgeTask,
  JudgeTaskExtraInfo
} from "@/judge/judge-queue.service";
import { JudgeTaskService } from "@/judge/judge-task-service.interface";
import { ProblemFileType } from "@/problem/problem-file.entity";
import { ProblemJudgeInfo } from "@/problem/problem-judge-info.interface";
import { UserService } from "@/user/user.service";
import { ProblemSampleData } from "@/problem/problem-sample-data.interface";
import { LockService } from "@/redis/lock.service";
import { JudgeGateway } from "@/judge/judge.gateway";
import { ProblemTypeFactoryService } from "@/problem-type/problem-type-factory.service";
import { AuditLogObjectType, AuditService } from "@/audit/audit.service";
import { MinioSignFor, FileService } from "@/file/file.service";
import { ConfigService } from "@/config/config.service";
import { FileEntity } from "@/file/file.entity";
import { UserPrivilegeService, UserPrivilegeType } from "@/user/user-privilege.service";
import { ContestService, ContestPermissionType, RegisteredContestSubmissionScope } from "@/contest/contest.service";

import { ContestEntity } from "@/contest/contest.entity";
import { GroupService } from "@/group/group.service";

import { MetricsService } from "@/metrics/metrics.service";
import { ProblemReviewService } from "@/problem-review/problem-review.service";
import { HackAttemptEntity, HackState } from "@/hack/hack.entity";
import { extraTestLock, isExtraTestSubmission } from "@/hack/extra-test.types";

import { submissionAuthorScope } from "./submission-author-scope";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import { SubmissionContent } from "./submission-content.interface";
import { SubmissionProgressService, SubmissionEventType } from "./submission-progress.service";
import { SubmissionStatisticsService } from "./submission-statistics.service";
import { ContestSubmissionPhase, SubmissionEntity } from "./submission.entity";
import { SubmissionDetailEntity } from "./submission-detail.entity";
import { SubmissionStatus } from "./submission-status.enum";
import { RemoteSubmissionCompletionEntity } from "./remote-submission-completion.entity";

import { FileUploadInfoDto, SignedFileUploadRequestDto } from "@/file/dto";

import { SubmissionBasicMetaDto } from "./dto";

export enum SubmissionPermissionType {
  View = "View",
  Cancel = "Cancel",
  Rejudge = "Rejudge",
  ManagePublicness = "ManagePublicness",
  Delete = "Delete"
}

export interface SubmissionTaskExtraInfo extends JudgeTaskExtraInfo {
  problemType: ProblemType;
  judgeInfo: ProblemJudgeInfo;
  samples?: ProblemSampleData;
  testData: Record<string, string>; // filename -> uuid
  submissionContent: SubmissionContent;
  file?: {
    uuid: string;
    url: string;
  };
}

function makeSubmissionPriority(
  id: number,
  userPendingCount: number,
  userOccupiedTimeRecently: number,
  avgEveryUsersOccupiedTimeRecently: number,
  stdEveryUsersOccupiedTimeRecently: number,
  priorityType: JudgeTaskPriorityType
): number {
  // For any `x` > 1, the larger `x` is, the smaller `1 / x` will be,
  // so the less `priority - (1 / x)` will increase the priority

  // Let `x` = `t_1` * `t_2` * `t_3` ....
  // For some `t_i` in [1, `n_i`], the smaller `n_i`, the more significantly it will influence `x`
  // Because, with the same `t_i`, increasing other `t_j`s will influence `x` less significantly

  // A submission by a user with more pending submissions will have much lower priority
  const t1 = userPendingCount + 1;
  // Multiple submissions, with the same number of pending submissions by their users will be compared by their IDs
  // We should make ID much larger and increase much slower to prevent it from influencing the priority more than pending count
  const t2 = id + 1000000;

  // The more time the user occupied recently, the lower the submission' priority will be
  // We assume the total time occupied by each user fits normal distribution
  // k: the user's occupied time = average + k * standard deviation
  const k = (userOccupiedTimeRecently - avgEveryUsersOccupiedTimeRecently) / stdEveryUsersOccupiedTimeRecently;

  // We map k ** 2 to a number in [1, 100] to have a more significant influence than ID but less than pending count
  const T3_MIN = 1;
  const T3_MAX = 100;
  const K_MIN = 1;
  const K_MAX = 3;
  let t3: number;
  // All time occupied recently is by this user means no other users are submitting, no need to decrease its priority
  if (Number.isNaN(k) || k < 1) t3 = T3_MIN;
  // If a user's occupied time > average + 3 * standard deviation, we decrease its priotity to the lowest
  else if (k > 3) t3 = T3_MAX;
  // If a user's occupied time > average + 1 * standard deviation, we start decreasing its priority
  else t3 = ((k ** 2 - K_MIN) / (K_MAX - K_MIN)) * (T3_MAX - T3_MIN) + T3_MIN;

  // So a larger `x` will lead to a lower priority as we use `priority - (1 / x)`
  const x = t1 * t2 * t3;

  return priorityType - 1 / x;
}

@Injectable()
export class SubmissionService
  implements JudgeTaskService<SubmissionProgress, SubmissionTaskExtraInfo>, OnModuleInit, OnModuleDestroy
{
  private remoteCompletionTimer: ReturnType<typeof setInterval>;

  private retryingRemoteCompletions = false;

  constructor(
    @InjectDataSource()
    private connection: DataSource,
    @InjectRepository(SubmissionEntity)
    private readonly submissionRepository: Repository<SubmissionEntity>,
    @InjectRepository(SubmissionDetailEntity)
    private readonly submissionDetailRepository: Repository<SubmissionDetailEntity>,
    private readonly problemService: ProblemService,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    private readonly judgeQueueService: JudgeQueueService,
    private readonly lockService: LockService,
    private readonly submissionProgressService: SubmissionProgressService,
    private readonly submissionStatisticsService: SubmissionStatisticsService,
    private readonly judgeGateway: JudgeGateway,
    @Inject(forwardRef(() => AuditService))
    private readonly auditService: AuditService,
    private readonly fileService: FileService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    @Inject(forwardRef(() => ContestService))
    private readonly contestService: ContestService,
    @Inject(forwardRef(() => GroupService))
    private readonly groupService: GroupService,
    private readonly metricsService: MetricsService,
    @Inject(forwardRef(() => ProblemReviewService))
    private readonly problemReviewService: ProblemReviewService
  ) {
    this.judgeQueueService.registerTaskType(JudgeTaskType.Submission, this);

    this.auditService.registerObjectTypeQueryHandler(AuditLogObjectType.Submission, async submissionId => {
      const submission = await this.findSubmissionById(submissionId);
      return !submission ? null : await this.getSubmissionBasicMeta(submission);
    });
  }

  private readonly metricSubmissionJudgeTime = this.metricsService.histogram(
    "syzoj_ng_submission_judge_time_seconds",
    this.metricsService.histogram.BUCKETS_TIME_10M_30
  );

  onModuleInit(): void {
    this.remoteCompletionTimer = setInterval(() => {
      if (this.retryingRemoteCompletions) return;
      this.retryingRemoteCompletions = true;
      this.retryRemoteCompletions()
        .catch(() => logger.warn("Remote submission completion retry failed"))
        .finally(() => {
          this.retryingRemoteCompletions = false;
        });
    }, 5000);
    this.remoteCompletionTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.remoteCompletionTimer);
  }

  async findSubmissionById(submissionId: number): Promise<SubmissionEntity> {
    return await this.submissionRepository.findOneBy({
      id: submissionId
    });
  }

  async findSubmissionByTaskId(taskId: string): Promise<SubmissionEntity> {
    return await this.submissionRepository.findOneBy({
      taskId
    });
  }

  async findSubmissionsByExistingIds(submissionIds: number[]): Promise<SubmissionEntity[]> {
    if (submissionIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(submissionIds));
    const records = await this.submissionRepository.findByIds(uniqueIds);
    const map = Object.fromEntries(records.map(record => [record.id, record]));
    return submissionIds.map(submissionId => map[submissionId]);
  }

  async canViewOtherSubmissions(user: UserEntity, contest?: ContestEntity, problemId?: number): Promise<boolean> {
    if (!user) return false;
    if (user.isAdmin) return true;
    if (
      contest &&
      (!this.contestService.isEnded(contest) ||
        !(await this.contestService.userHasPermission(user, contest, ContestPermissionType.View)))
    ) {
      return false;
    }
    return await this.hasPassedOrdinaryTests(user.id, problemId);
  }

  private async hasPassedOrdinaryTests(userId: number, problemId?: number): Promise<boolean> {
    const query = this.ordinaryAcceptedSubmissions(userId);
    if (problemId != null) query.andWhere("passed.problemId = :passedProblemId", { passedProblemId: problemId });
    return !!(await query.limit(1).getRawOne());
  }

  private ordinaryAcceptedSubmissions(userId: number) {
    // The original verdict survives an extra-test deduction or a direct Hack in separate result fields.
    return this.submissionRepository
      .createQueryBuilder("passed")
      .select("1")
      .where("passed.submitterId = :viewerId", { viewerId: userId })
      .andWhere(
        `(passed.status = :ordinaryAccepted OR (
          passed.taskId IS NULL AND passed.status <> :canceledStatus AND (
            (passed.extraTestsRevision IS NOT NULL AND EXISTS (
              SELECT 1 FROM submission_detail AS detail WHERE detail.submissionId = passed.id
                AND JSON_UNQUOTE(JSON_EXTRACT(detail.result, '$.extraTests.ordinaryStatus')) = :ordinaryAccepted
            )) OR EXISTS (
              SELECT 1 FROM hack_attempt AS hack WHERE hack.targetSubmissionId = passed.id
                AND hack.revokedAt IS NULL AND hack.extraTestCaseId IS NULL
                AND ((hack.state = :successfulHack
                  AND JSON_UNQUOTE(JSON_EXTRACT(hack.regularResult, '$.status')) = :ordinaryAccepted)
                  OR (hack.replay = TRUE AND hack.targetRevision = passed.judgeResultRevision
                    AND hack.state IN (:...replayingHackStates)))
            )
          )
        ))`,
        {
          ordinaryAccepted: SubmissionStatus.Accepted,
          canceledStatus: SubmissionStatus.Canceled,
          successfulHack: HackState.Succeeded,
          replayingHackStates: [HackState.Queued, HackState.Running]
        }
      );
  }

  async canReadProgress(viewerId: number, submission: SubmissionEntity): Promise<boolean> {
    const viewer = await this.userService.findUserById(viewerId);
    if (!viewer) return false;
    const locked = await this.contestService.getContestAccessRestriction(viewer);
    if (
      locked.length &&
      (submission.submitterId !== viewer.id || !locked.some(contest => contest.id === submission.contestId))
    ) {
      return false;
    }
    return await this.userHasPermission(viewer, submission, SubmissionPermissionType.View);
  }

  async userHasPermission(
    user: UserEntity,
    submission: SubmissionEntity,
    type: SubmissionPermissionType,
    problem?: ProblemEntity,
    hasPrivilege?: boolean
  ): Promise<boolean> {
    switch (type) {
      // Group admins can read submissions by members of their managed groups.
      case SubmissionPermissionType.View:
        if (!user) return false;
        if (submission.contestId) {
          const contest = await this.contestService.findContestById(submission.contestId);
          if (contest?.groupIds) {
            if (user.isAdmin || (await this.contestService.canViewAllContestSubmissions(user, contest))) return true;
            return user.id === submission.submitterId
              ? await this.contestService.userHasPermission(user, contest, ContestPermissionType.View)
              : await this.canViewOtherSubmissions(user, contest, submission.problemId);
          }
          if (user.isAdmin || user.id === submission.submitterId) return true;
          if (await this.groupService.isGroupAdminOfUser(user.id, submission.submitterId)) return true;
          return !!contest && (await this.canViewOtherSubmissions(user, contest, submission.problemId));
        }
        if (user.isAdmin || user.id === submission.submitterId) return true;
        if (await this.groupService.isGroupAdminOfUser(user.id, submission.submitterId)) return true;
        return (
          (await this.canViewOtherSubmissions(user, undefined, submission.problemId)) &&
          (await this.problemService.userHasPermission(
            user,
            problem ?? (await this.problemService.findProblemById(submission.problemId)),
            ProblemPermissionType.View
          ))
        );

      // Submitter and those who has the Modify permission of the submission's problem can Cancel a submission
      case SubmissionPermissionType.Cancel:
        if (!user) return false;
        if (user.id === submission.submitterId) return true;
        return await this.problemService.userHasPermission(
          user,
          problem ?? (await this.problemService.findProblemById(submission.problemId)),
          ProblemPermissionType.Modify,
          hasPrivilege
        );

      // Those who has the Modify permission of the submission's problem can Rejudge a submission
      case SubmissionPermissionType.Rejudge:
        if (submission.remote) return false;
        return await this.problemService.userHasPermission(
          user,
          problem ?? (await this.problemService.findProblemById(submission.problemId)),
          ProblemPermissionType.Modify,
          hasPrivilege
        );

      // Admins can manage a submission's publicness or delete a submission
      case SubmissionPermissionType.ManagePublicness:
      case SubmissionPermissionType.Delete:
        if (!user) return false;
        else if (user.isAdmin) return true;
        else if (
          hasPrivilege ??
          (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem))
        )
          return true;
        else return false;

      default:
        return false;
    }
  }

  async querySubmissions(
    problemId: number,
    contestId: number,
    contestProblemIndex: number,
    submitterId: number,
    codeLanguage: string,
    status: SubmissionStatus,
    minId: number,
    maxId: number,
    takeCount: number,
    allowedSubmitterIds?: number[],
    otherSubmissionContestIds?: number[],
    viewerId?: number,
    allowOtherPractice?: boolean,
    contestScope?: RegisteredContestSubmissionScope
  ): Promise<{ result: SubmissionEntity[]; hasSmallerId: boolean; hasLargerId: boolean }> {
    const queryBuilder = this.submissionRepository.createQueryBuilder();
    const includeOtherPractice = allowOtherPractice ?? true;

    if (allowedSubmitterIds) {
      if (allowedSubmitterIds.length === 0) queryBuilder.andWhere("1 = 0");
      else
        queryBuilder.andWhere(
          new Brackets(scope => {
            if (contestScope) scope.where(submissionAuthorScope(queryBuilder.alias, allowedSubmitterIds, contestScope));
            else scope.where("submitterId IN (:...allowedSubmitterIds)", { allowedSubmitterIds });
            if (!otherSubmissionContestIds || (!includeOtherPractice && !otherSubmissionContestIds.length)) return;
            scope.orWhere(
              new Brackets(others => {
                others.where(
                  new Brackets(resources => {
                    if (includeOtherPractice) {
                      resources.where(
                        problemId
                          ? "contestId IS NULL"
                          : "(contestId IS NULL AND problemId IN (SELECT id FROM problem WHERE isPublic = true))"
                      );
                    }
                    if (otherSubmissionContestIds.length) {
                      resources.orWhere("contestId IN (:...otherSubmissionContestIds)", { otherSubmissionContestIds });
                    }
                  })
                );
                if (viewerId) {
                  const passed = this.ordinaryAcceptedSubmissions(viewerId).andWhere(
                    `passed.problemId = ${queryBuilder.alias}.problemId`
                  );
                  others.andWhere(`EXISTS (${passed.getQuery()})`, passed.getParameters());
                }
              })
            );
          })
        );
    }

    if (problemId) {
      queryBuilder.andWhere("problemId = :problemId", {
        problemId
      });
    }

    if (contestId) {
      queryBuilder.andWhere("contestId = :contestId", {
        contestId
      });
    }

    if (contestProblemIndex) {
      queryBuilder.andWhere("contestProblemIndex = :contestProblemIndex", {
        contestProblemIndex
      });
    }

    if (submitterId) {
      queryBuilder.andWhere("submitterId = :submitterId", {
        submitterId
      });
    }

    if (codeLanguage) {
      queryBuilder.andWhere("codeLanguage = :codeLanguage", {
        codeLanguage
      });
    }

    if (status) {
      queryBuilder.andWhere("status = :status", {
        status
      });
    }

    const queryBuilderWithoutPagination = queryBuilder.clone();

    let reversed = false;
    if (minId != null) {
      queryBuilder.andWhere("id >= :minId", {
        minId
      });
      queryBuilder.orderBy("id", "ASC");
      reversed = true;
    } else if (maxId != null) {
      queryBuilder.andWhere("id <= :maxId", {
        maxId
      });
      queryBuilder.orderBy("id", "DESC");
    } else {
      queryBuilder.orderBy("id", "DESC");
    }

    queryBuilder.take(takeCount);

    const result = await queryBuilder.getMany();
    if (reversed) result.reverse();

    if (result.length === 0)
      return {
        result: [],
        hasSmallerId: false,
        hasLargerId: false
      };

    const largestId = result[0].id;
    const smallestId = result[result.length - 1].id;
    const [hasSmallerId, hasLargerId] = await Promise.all([
      queryBuilderWithoutPagination
        .clone()
        .select("1")
        .andWhere("id < :smallestId", { smallestId })
        .take(1)
        .getRawOne(),
      queryBuilderWithoutPagination.clone().select("1").andWhere("id > :largestId", { largestId }).take(1).getRawOne()
    ]);

    return {
      result,
      hasSmallerId: !!hasSmallerId,
      hasLargerId: !!hasLargerId
    };
  }

  /**
   * @param problem Should be locked by `ProblemService.lockProblemById(id, "Read")`.
   */
  async createSubmission(
    submitter: UserEntity,
    problem: ProblemEntity,
    content: SubmissionContent,
    uploadInfo: FileUploadInfoDto,
    contestId?: number,
    contestProblemIndex?: number,
    contestPhase?: ContestSubmissionPhase,
    submitTime = new Date()
  ): Promise<
    [
      errors: ValidationError[],
      fileUploadErrorOrRequest:
        | "FILE_UUID_EXISTS"
        | "FILE_NOT_UPLOADED"
        | "FILE_TOO_LARGE"
        | SignedFileUploadRequestDto,
      submission: SubmissionEntity
    ]
  > {
    if (problem.submissionMethod && problem.submissionMethod !== SubmissionMethod.Local)
      throw new BadRequestException("USE_REMOTE_SUBMISSION");
    const problemTypeService = this.problemTypeFactoryService.type(problem.type);

    if ([ProblemType.Traditional, ProblemType.Interaction].includes(problem.type)) {
      (content as { skipSamples?: boolean }).skipSamples = true;
    }

    const validationError = await problemTypeService.validateSubmissionContent(content);
    if (validationError && validationError.length > 0) return [validationError, null, null];

    const [fileUploadErrorOrRequest, submission] = await this.connection.transaction<
      [
        fileUploadErrorOrRequest:
          | "FILE_UUID_EXISTS"
          | "FILE_NOT_UPLOADED"
          | "FILE_TOO_LARGE"
          | SignedFileUploadRequestDto,
        submission: SubmissionEntity
      ]
    >("READ COMMITTED", async transactionalEntityManager => {
      let file: FileEntity = null;
      if (problemTypeService.shouldUploadAnswerFile()) {
        const result = await this.fileService.processUploadRequest(
          uploadInfo,
          size => (size <= this.configService.config.resourceLimit.submissionFileSize ? null : "FILE_TOO_LARGE"),
          transactionalEntityManager
        );

        if (result instanceof FileEntity) file = result;
        else return [result, null];
      }

      // eslint-disable-next-line @typescript-eslint/no-shadow
      const submission = new SubmissionEntity();
      submission.isPublic = problem.isPublic;
      const pair = await problemTypeService.getCodeLanguageAndAnswerSizeFromSubmissionContentAndFile(content, file);
      submission.codeLanguage = pair.language;
      submission.answerSize = pair.answerSize;
      submission.score = null;
      submission.status = SubmissionStatus.Pending;
      submission.submitTime = submitTime;
      submission.problemId = problem.id;
      submission.contestId = contestId || null;
      submission.contestProblemIndex = contestProblemIndex || null;
      submission.contestPhase = contestPhase || null;
      submission.submitterId = submitter.id;
      await transactionalEntityManager.save(submission);

      const submissionDetail = new SubmissionDetailEntity();
      submissionDetail.submissionId = submission.id;
      submissionDetail.content = content;
      submissionDetail.fileUuid = uploadInfo?.uuid;
      submissionDetail.result = null;
      await transactionalEntityManager.save(submissionDetail);

      return [null, submission];
    });

    if (submission) {
      await this.problemService.updateProblemStatistics(problem.id, 1, 0);
      await this.userService.updateUserSubmissionCount(submitter.id, 1);

      try {
        await this.judgeSubmission(submission);
      } catch (e) {
        logger.error(`Failed to start judge for submission ${submission.id}: ${e}`);
      }

      return [null, null, submission];
    }

    return [null, fileUploadErrorOrRequest, null];
  }

  /** Called by the sync worker after checking source, account ownership and contest access. */
  async importRemoteSubmission(
    user: UserEntity,
    problem: ProblemEntity,
    incoming: RemoteSubmissionInfo & { sourceCode?: string },
    contest?: { id: number; problemIndex: number; phase: ContestSubmissionPhase },
    rememberObservation = false
  ): Promise<number | null> {
    const { sourceCode: providedSource, ...remote } = incoming;
    const sourceCode = validRemoteSource(providedSource) ? providedSource : undefined;
    const key = `${remote.platform}:${remote.id}:${problem.id}`;
    return await this.lockService.lock(`RemoteSubmission_${key}`, async () => {
      const existing = await this.submissionRepository.findOneBy({ remoteKey: key });
      if (existing && existing.submitterId !== user.id) return null;
      // The historical index can lag behind an original-site result (including rejudges).
      if (existing?.remote?.resultSource === "OriginalSite" && remote.resultSource === "AtCoderProblems") return null;
      // Only the content endpoint may return code. Never put it in submission metadata or events.
      remote.sourceAvailable = !!sourceCode || existing?.remote?.sourceAvailable || undefined;
      if (remote.platform === SubmissionMethod.AtCoder) {
        const previous = existing?.remote?.sourceSync;
        remote.sourceSync = remote.sourceAvailable
          ? previous?.status === "Available"
            ? previous
            : { status: "Available", failures: 0 }
          : scheduleAtcoderSource(previous, remote.status !== SubmissionStatus.Pending);
      }
      const submission =
        existing ||
        Object.assign(new SubmissionEntity(), {
          remoteKey: key,
          remote,
          taskId: null,
          isPublic: problem.isPublic,
          codeLanguage: remoteCodeLanguage(remote.language),
          answerSize: null,
          timeUsed: null,
          memoryUsed: null,
          score: null,
          status: SubmissionStatus.Pending,
          totalOccupiedTime: 0,
          submitTime: new Date(remote.submittedAt * 1000),
          problemId: problem.id,
          contestId: contest?.id || null,
          contestProblemIndex: contest?.problemIndex || null,
          contestPhase: contest?.phase || null,
          submitterId: user.id
        });
      const before = existing?.remote;
      const stale = before && before.observedAt > 0 && !(remote.observedAt >= before.observedAt);
      const preserveResult =
        before &&
        (stale || (submission.status !== SubmissionStatus.Pending && remote.status === SubmissionStatus.Pending));
      const nextRemote = {
        ...(preserveResult ? before : remote),
        sourceAvailable: remote.sourceAvailable,
        sourceSync: remote.sourceSync,
        passedTestCount: preserveResult
          ? before.passedTestCount ?? remote.passedTestCount
          : remote.passedTestCount ?? before?.passedTestCount,
        testset: preserveResult ? before.testset ?? remote.testset : remote.testset ?? before?.testset,
        historical: before?.historical ?? remote.historical,
        resultSavedAt: before?.resultSavedAt
      };
      const fullScore = problem.remoteProblem?.fullScore;
      const score =
        nextRemote.status === SubmissionStatus.Accepted
          ? 100
          : fullScore && nextRemote.points != null
          ? Math.max(0, Math.min(99, Math.round((nextRemote.points * 100) / fullScore)))
          : 0;
      const memoryUsed = nextRemote.memory == null ? null : Math.ceil(nextRemote.memory / 1024);
      const finalized =
        nextRemote.status !== SubmissionStatus.Pending &&
        (!existing ||
          submission.status !== nextRemote.status ||
          submission.score !== score ||
          submission.timeUsed !== nextRemote.time ||
          submission.memoryUsed !== memoryUsed ||
          before?.verdict !== nextRemote.verdict ||
          before?.points !== nextRemote.points ||
          before?.resultSource !== nextRemote.resultSource);
      const needsSource = !!sourceCode && !before?.sourceAvailable;
      const metadataChanged = (Object.keys(nextRemote) as (keyof RemoteSubmissionInfo)[]).some(
        field => (field !== "observedAt" || rememberObservation) && nextRemote[field] !== before?.[field]
      );
      if (existing && !finalized && !metadataChanged && !needsSource) return null;
      let savedAt: number | null = null;
      const update = async () => {
        const oldStatus = submission.status;
        const progress: SubmissionProgress = finalized
          ? {
              progressType: SubmissionProgressType.Finished,
              status: nextRemote.status,
              score,
              totalOccupiedTime: 0
            }
          : null;
        const detail = existing
          ? finalized || needsSource
            ? await this.getSubmissionDetail(submission)
            : null
          : Object.assign(new SubmissionDetailEntity(), { fileUuid: null, result: null });
        if ((finalized || needsSource) && !detail) throw new Error("REMOTE_SUBMISSION_MISSING_DETAIL");
        if (detail && (!existing || needsSource))
          detail.content = makeRemoteSourceContent(nextRemote.language, sourceCode || "", detail.content);
        if (progress) {
          detail.result = progress;
          nextRemote.resultSavedAt = Date.now();
          Object.assign(submission, { status: progress.status, score, timeUsed: nextRemote.time, memoryUsed });
        }
        submission.remote = nextRemote;
        await this.connection.transaction("READ COMMITTED", async manager => {
          await manager.save(submission);
          if (detail) {
            detail.submissionId = submission.id;
            await manager.save(detail);
          }
          if (!existing) {
            await manager.increment(ProblemEntity, { id: problem.id }, "submissionCount", 1);
            await manager.increment(UserEntity, { id: user.id }, "submissionCount", 1);
          }
          if (!progress) return;
          const firstAccepted = await this.updateAcceptedStatistics(oldStatus, submission, manager);
          const completions = manager.getRepository(RemoteSubmissionCompletionEntity);
          const previous = await completions.findOneBy({ submissionId: submission.id });
          await completions.save({
            submissionId: submission.id,
            firstAccepted:
              !nextRemote.historical &&
              progress.status === SubmissionStatus.Accepted &&
              (firstAccepted || !!previous?.firstAccepted),
            failures: 0,
            nextAttemptAt: new Date()
          });
        });
        if (finalized) savedAt = Date.now();
      };
      const persist = async () => {
        if (finalized && [submission.status, nextRemote.status].includes(SubmissionStatus.Accepted))
          await this.lockService.lock(`finishAcceptedSubmission_${user.id}_${problem.id}`, () =>
            this.lockService.lock(`updateUserAcceptedCount_${user.id}_${problem.id}`, update)
          );
        else await update();
      };
      if (existing)
        await this.lockService.lock(`Submission_${submission.id}`, async () => {
          const current = await this.findSubmissionById(submission.id);
          if (!current || current.remoteKey !== key) return;
          submission.isPublic = current.isPublic;
          await persist();
          if (finalized) await this.finishRemoteCompletion(submission);
        });
      else {
        await persist();
        if (finalized)
          await this.lockService.lock(`Submission_${submission.id}`, () => this.finishRemoteCompletion(submission));
      }
      return savedAt;
    });
  }

  private async retryRemoteCompletions(): Promise<void> {
    const overdue = await this.connection.getRepository(RemoteSubmissionCompletionEntity).find({
      where: { nextAttemptAt: LessThanOrEqual(new Date()) },
      order: { nextAttemptAt: "ASC", submissionId: "ASC" },
      take: 10
    });
    for (const job of overdue) {
      // eslint-disable-next-line no-await-in-loop -- Keep this database retry batch bounded.
      await this.lockService.lock(`Submission_${job.submissionId}`, async () => {
        const submission = await this.findSubmissionById(job.submissionId);
        if (submission) await this.finishRemoteCompletion(submission);
      });
    }
  }

  /** Caller holds the submission lock. Cache invalidation and ranklist rebuild can be replayed. */
  private async finishRemoteCompletion(submission: SubmissionEntity): Promise<void> {
    const completions = this.connection.getRepository(RemoteSubmissionCompletionEntity);
    const where = { submissionId: submission.id };
    const job = await completions.findOneBy(where);
    if (!job || +job.nextAttemptAt > Date.now()) return;
    let progress: SubmissionProgress;
    try {
      await this.submissionStatisticsService.invalidateProblemStatistics(submission.problemId);
      if (submission.contestId) await this.updateContestRanklist(null, submission);
      progress = (await this.getSubmissionDetail(submission))?.result;
      await completions.delete(where);
    } catch {
      const failures = Math.min(job.failures + 1, 30);
      await completions.update(where, {
        failures,
        nextAttemptAt: new Date(Date.now() + Math.min(300000, 5000 * 2 ** failures))
      });
      logger.warn(`Remote submission ${submission.id} completion deferred (attempt ${failures})`);
      return;
    }
    if (progress) {
      progress.isFirstAccepted = job.firstAccepted;
      await this.submissionProgressService
        .emitSubmissionEvent(submission.id, SubmissionEventType.Progress, progress)
        .catch(() => logger.warn(`Remote submission ${submission.id} progress notification failed`));
    }
  }

  getRemoteMeta(submission: SubmissionEntity): RemoteSubmissionInfo {
    if (!submission.remote) return submission.remote;
    const { sourceSync, ...remote } = submission.remote;
    delete remote.observedAt;
    delete remote.resultSavedAt;
    if (remote.platform !== SubmissionMethod.AtCoder) return remote;
    return {
      ...remote,
      sourceStatus: remote.sourceAvailable ? "Available" : sourceSync?.status || "Pending",
      sourceError: sourceSync?.error,
      sourceRetryAt: sourceSync?.nextAttemptAt
    };
  }

  /** Caller holds the remote-submission and submission locks. Shared by CF imports and source backfills. */
  private async saveRemoteContent(
    submission: SubmissionEntity,
    remote: RemoteSubmissionInfo,
    source?: string
  ): Promise<void> {
    const detail = source === undefined ? null : await this.getSubmissionDetail(submission);
    if (source !== undefined && !detail) throw new Error("REMOTE_SOURCE_MISSING_DETAIL");
    if (detail) detail.content = makeRemoteSourceContent(remote.language, source, detail.content);
    submission.remote = remote;
    await this.connection.transaction(async manager => {
      await manager.save(submission);
      if (detail) await manager.save(detail);
    });
  }

  /** Source-only update: do not re-import verdicts, statistics, review tasks or first-AC events. */
  async saveRemoteSource(expected: SubmissionEntity, source: string): Promise<void> {
    if (!source?.trim()) throw new Error("REMOTE_SOURCE_MISSING");
    if (!validRemoteSource(source)) throw new Error("REMOTE_SOURCE_TOO_LARGE");
    await this.lockService.lock(`RemoteSubmission_${expected.remoteKey}`, async () => {
      await this.lockService.lock(`Submission_${expected.id}`, async () => {
        const submission = await this.findSubmissionById(expected.id);
        if (
          !submission ||
          submission.remoteKey !== expected.remoteKey ||
          submission.submitterId !== expected.submitterId ||
          submission.remote?.platform !== SubmissionMethod.AtCoder ||
          submission.remote.id !== expected.remote.id ||
          submission.remote.contestId !== expected.remote.contestId ||
          submission.remote.taskId !== expected.remote.taskId ||
          submission.remote.handle.toLowerCase() !== expected.remote.handle.toLowerCase()
        )
          throw new Error("REMOTE_SOURCE_IDENTITY_MISMATCH");
        if (submission.remote.sourceAvailable) return;
        await this.saveRemoteContent(
          submission,
          {
            ...submission.remote,
            sourceAvailable: true,
            sourceSync: { status: "Available", failures: 0 }
          },
          source
        );
      });
    });
  }

  async getSubmissionBasicMeta(submission: SubmissionEntity): Promise<SubmissionBasicMetaDto> {
    return {
      id: submission.id,
      remote: this.getRemoteMeta(submission),
      isPublic: submission.isPublic,
      contestId: submission.contestId,
      contestProblemIndex: submission.contestProblemIndex,
      contestPhase: submission.contestPhase,
      codeLanguage: submission.codeLanguage,
      answerSize: submission.answerSize,
      score: submission.score,
      status: submission.status,
      submitTime: submission.submitTime,
      timeUsed: submission.timeUsed,
      memoryUsed: submission.memoryUsed
    };
  }

  async getSubmissionDetail(submission: SubmissionEntity): Promise<SubmissionDetailEntity> {
    return await this.submissionDetailRepository.findOneBy({
      submissionId: submission.id
    });
  }

  async getUserRecentlySubmissionCountPerDay(
    user: UserEntity,
    days: number,
    timezone: string,
    now: string
  ): Promise<number[]> {
    if (!moment.tz.zone(timezone)) timezone = "UTC";

    const startDate = moment(now)
      .tz(timezone)
      .startOf("day")
      .subtract(days - 1, "day");

    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const getConvertTimezoneExpression = (valueToBeConverted: string) =>
      timezone === localTimezone ? valueToBeConverted : `CONVERT_TZ(${valueToBeConverted}, :localTimezone, :timezone)`;
    const queryResult: { submitDate: Date; count: string }[] = await this.submissionRepository
      .createQueryBuilder()
      .select(`DATE(${getConvertTimezoneExpression("submitTime")})`, "submitDate")
      .addSelect("COUNT(*)", "count")
      .where("submitterId = :submitterId", { submitterId: user.id })
      .andWhere(`submitTime >= DATE_SUB(${getConvertTimezoneExpression(":now")}, INTERVAL :offsetDays DAY)`, {
        now,
        offsetDays: days - 1
      })
      .groupBy("submitDate")
      .setParameters({
        localTimezone,
        timezone
      })
      .getRawMany();

    // The database doesn't support timezone
    if (queryResult.length === 1 && queryResult[0].submitDate === null) return new Array(days).fill(0);

    const map = new Map(
      queryResult.map(row => [
        // Get the timestemp of result datetime
        // 1. Get the date string of result datetime
        // 2. Get the moment() object in requested timezone of the date
        // 3. Get its timestamp
        moment.tz(moment(row.submitDate).format("YYYY-MM-DD"), timezone).valueOf(),
        Number(row.count)
      ])
    );

    const result = [...new Array(days).keys()].map(i => map.get(startDate.clone().add(i, "day").valueOf()) || 0);

    return result;
  }

  /**
   * @param submission Must be locked (or just created, ID not exposed to user).
   */
  async judgeSubmission(submission: SubmissionEntity, isRejudge?: boolean): Promise<void> {
    const oldSubmission = { ...submission };

    if (submission.taskId) {
      this.judgeGateway.cancelTask(submission.taskId);
    }

    submission.taskId = uuid();
    submission.score = null;
    submission.status = SubmissionStatus.Pending;
    submission.timeUsed = null;
    submission.memoryUsed = null;
    await this.submissionRepository.save(submission);

    const [
      userPendingCount,
      userOccupiedTimeRecently,
      avgEveryUsersOccupiedTimeRecently,
      stdEveryUsersOccupiedTimeRecently
    ] = await (async () => {
      // For performance reasons, dynamic task priority could be disabled to reduce database stress
      if (!this.configService.config.preference.serverSideOnly.dynamicTaskPriority) return [0, 0, 0, 0];

      // If we are rejudging some submission, don't consider the user's influence to judge queue for priority
      if (isRejudge) return [0, 0, 0, 0];

      const selectTotalOccupiedTimeRecently = (qb: QueryBuilder<SubmissionEntity>) =>
        qb.select("SUM(totalOccupiedTime)", "total").andWhere("submitTime >= NOW() - INTERVAL 15 MINUTE");

      // eslint-disable-next-line @typescript-eslint/no-shadow
      const [userPendingCount, userOccupiedTimeRecently, avgAndStdEveryUsersOccupiedTimeRecently] = await Promise.all([
        // userPendingCount
        this.submissionRepository.countBy({
          status: SubmissionStatus.Pending,
          submitterId: submission.submitterId
        }),
        // userOccupiedTimeRecently
        selectTotalOccupiedTimeRecently(this.submissionRepository.createQueryBuilder())
          .where({
            submitterId: submission.submitterId
          })
          .getRawOne<{ total: number }>()
          .then(result => result.total),
        // avgAndStdEveryUsersOccupiedTimeRecently
        this.connection
          .createQueryBuilder()
          .select("AVG(total)", "avg")
          .addSelect("STD(total)", "std")
          .from(
            qb =>
              selectTotalOccupiedTimeRecently(qb.select().from(SubmissionEntity, "submission")).groupBy(
                "submission.submitterId"
              ),
            "totalResult"
          )
          .getRawOne<{ avg: number; std: number }>()
      ]);

      return [
        userPendingCount,
        userOccupiedTimeRecently,
        avgAndStdEveryUsersOccupiedTimeRecently.avg,
        avgAndStdEveryUsersOccupiedTimeRecently.std
      ];
    })();

    await this.judgeQueueService.pushTask(
      submission.taskId,
      JudgeTaskType.Submission,
      makeSubmissionPriority(
        submission.id,
        userPendingCount,
        userOccupiedTimeRecently,
        avgEveryUsersOccupiedTimeRecently,
        stdEveryUsersOccupiedTimeRecently,
        isRejudge ? JudgeTaskPriorityType.Medium : JudgeTaskPriorityType.High
      )
    );

    await this.onSubmissionUpdated(oldSubmission, submission);
  }

  async rejudgeSubmission(submission: SubmissionEntity): Promise<void> {
    if (submission.remote) throw new BadRequestException("REMOTE_REJUDGE_UNSUPPORTED");
    // eslint-disable-next-line @typescript-eslint/no-shadow
    await this.lockSubmission(submission, true, async submission => {
      if (!submission) return;
      if (
        await this.connection
          .getRepository(HackAttemptEntity)
          .countBy({ targetSubmissionId: submission.id, replay: true })
      ) {
        throw new ConflictException("HACK_RECHECK_PENDING");
      }

      await this.judgeSubmission(submission, true);

      const submissionDetail = await this.getSubmissionDetail(submission);
      submissionDetail.result = null;
      await this.submissionDetailRepository.save(submissionDetail);
    });
  }

  async cancelSubmission(submission: SubmissionEntity): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-shadow
    const canceled = await this.lockSubmission(submission, true, async submission => {
      if (!submission || !submission.taskId) return false;

      this.judgeGateway.cancelTask(submission.taskId);

      const oldSubmission = { ...submission };

      submission.taskId = null;
      submission.score = null;
      submission.status = SubmissionStatus.Canceled;
      submission.timeUsed = null;
      submission.memoryUsed = null;

      const submissionDetail = await this.getSubmissionDetail(submission);
      submissionDetail.result = null;

      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        await transactionalEntityManager.save(submission);
        await transactionalEntityManager.save(submissionDetail);
      });

      await this.onSubmissionUpdated(oldSubmission, submission);

      return true;
    });

    if (!canceled) return;

    await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Canceled);
  }

  async setSubmissionPublic(submission: SubmissionEntity, isPublic: boolean): Promise<void> {
    submission.isPublic = isPublic;
    await this.submissionRepository.save(submission);
  }

  async setSubmissionsPublic(problemId: number, isPublic: boolean): Promise<void> {
    await this.submissionRepository.update({ problemId }, { isPublic });
  }

  async deleteSubmission(submission: SubmissionEntity): Promise<void> {
    // This function updates related info, lock the problem for Read first, then lock the submission
    let deleteFileActually: () => void = null;
    // eslint-disable-next-line @typescript-eslint/no-shadow
    await this.lockSubmission(submission, true, async submission => {
      if (!submission) return;

      if (submission.taskId) {
        this.judgeGateway.cancelTask(submission.taskId);
        await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Deleted);
      }

      await this.connection.transaction("READ COMMITTED", async transactionalEntityManager => {
        const submissionDetail = await this.getSubmissionDetail(submission);
        if (submissionDetail.fileUuid)
          deleteFileActually = await this.fileService.deleteFile(submissionDetail.fileUuid, transactionalEntityManager);

        await transactionalEntityManager.remove(submission);
      });

      await this.submissionStatisticsService.onSubmissionUpdated(submission, null);
      await this.updateContestRanklist(submission, null);
      if (submission.status === SubmissionStatus.Accepted) {
        await this.problemService.updateProblemStatistics(submission.problemId, -1, -1);
        await this.userService.updateUserAcceptedCount(submission.submitterId, submission.problemId, "AC_TO_NON_AC");
      } else {
        await this.problemService.updateProblemStatistics(submission.problemId, -1, 0);
      }
    });
    if (deleteFileActually) deleteFileActually();
  }

  /**
   * This function updates related info, the problem must be locked for Read first, then the submission must be locked.
   */
  private async onSubmissionUpdated(oldSubmission: SubmissionEntity, submission: SubmissionEntity): Promise<boolean> {
    await this.submissionStatisticsService.onSubmissionUpdated(oldSubmission, submission);
    const affectsContestRanklist = [oldSubmission, submission].some(
      item => item.contestId && ![SubmissionStatus.Pending, SubmissionStatus.Canceled].includes(item.status)
    );
    if (affectsContestRanklist) await this.updateContestRanklist(oldSubmission, submission);

    return await this.updateAcceptedStatistics(oldSubmission.status, submission);
  }

  private async updateContestRanklist(oldSubmission: SubmissionEntity | null, submission: SubmissionEntity | null) {
    const related = submission || oldSubmission;
    if (!related?.contestId) return;
    await this.lockService.lock(`ContestPlayer_${related.contestId}_${related.submitterId}`, () =>
      this.contestService.onSubmissionUpdated(oldSubmission, submission)
    );
  }

  private async updateAcceptedStatistics(
    oldStatus: SubmissionStatus,
    submission: SubmissionEntity,
    transaction?: EntityManager,
    advanceReview = true
  ): Promise<boolean> {
    const oldAccepted = oldStatus === SubmissionStatus.Accepted;
    const newAccepted = submission.status === SubmissionStatus.Accepted;
    if (!oldAccepted && newAccepted) {
      await this.problemService.updateProblemStatistics(submission.problemId, 0, 1, transaction);
      const isFirstAccepted = await this.userService.updateUserAcceptedCount(
        submission.submitterId,
        submission.problemId,
        "NON_AC_TO_AC",
        transaction
      );
      if (advanceReview && !submission.remote?.historical)
        await this.problemReviewService.onAcceptedSubmission(submission, transaction);
      return isFirstAccepted;
    } else if (oldAccepted && !newAccepted) {
      await this.problemService.updateProblemStatistics(submission.problemId, 0, -1, transaction);
      await this.userService.updateUserAcceptedCount(
        submission.submitterId,
        submission.problemId,
        "AC_TO_NON_AC",
        transaction
      );
    }

    return false;
  }

  // The caller serializes both the target and the user's accepted count, and writes the Hack record in this transaction.
  async storeHackResult(
    manager: EntityManager,
    submission: SubmissionEntity,
    result: SubmissionProgress,
    updateResources = false
  ): Promise<void> {
    const oldStatus = submission.status;
    const detail = await manager.findOneByOrFail(SubmissionDetailEntity, { submissionId: submission.id });
    detail.result = result;
    submission.taskId = null;
    submission.judgeResultRevision = uuid();
    submission.status = result.status;
    submission.score = result.score;
    submission.extraTestsRevision = result.extraTests?.version ?? null;
    if (updateResources) {
      const problem = await manager.findOneByOrFail(ProblemEntity, { id: submission.problemId });
      const resource = this.problemTypeFactoryService
        .type(problem.type)
        .getTimeAndMemoryUsedFromFinishedSubmissionProgress(result);
      submission.timeUsed = resource.timeUsed;
      submission.memoryUsed = resource.memoryUsed;
    }
    await manager.save(submission);
    await manager.save(detail);
    await this.updateAcceptedStatistics(oldStatus, submission, manager, false);
  }

  async refreshHackResult(id: number) {
    const submission = await this.findSubmissionById(id);
    if (!submission) return;
    await this.submissionStatisticsService.invalidateForProblem(submission.problemId);
    await this.updateContestRanklist(null, submission);
    if (submission.status === SubmissionStatus.Pending) return;
    const detail = await this.getSubmissionDetail(submission);
    await this.submissionProgressService.emitSubmissionEvent(id, SubmissionEventType.Progress, {
      ...detail.result,
      progressType: SubmissionProgressType.Finished,
      isFirstAccepted: false
    });
  }

  async watchesExtraTests(problem: ProblemEntity, submission: SubmissionEntity) {
    if (!isExtraTestSubmission(problem, submission)) return false;
    return (await this.judgeQueueService.extraTestDispatcher?.watchesSubmission(problem, submission)) ?? false;
  }

  /**
   * This function updates related info, the problem must be locked for Read first, then the submission must be locked.
   */
  private async onSubmissionFinished(
    submission: SubmissionEntity,
    problem: ProblemEntity,
    progress: SubmissionProgress
  ): Promise<boolean> {
    const finishSubmission = async () => {
      const oldSubmission = { ...submission };

      const submissionDetail = await this.getSubmissionDetail(submission);
      submissionDetail.result = progress;

      submission.taskId = null;
      submission.judgeResultRevision = uuid();
      const challenge = await this.connection.getRepository(HackAttemptEntity).findOne({
        where: {
          targetSubmissionId: submission.id,
          state: HackState.Succeeded,
          revokedAt: IsNull(),
          extraTestCaseId: IsNull()
        },
        select: ["id", "verdict", "regularResult", "effectiveScore"],
        order: { id: "DESC" }
      });
      if (challenge && progress.status === SubmissionStatus.Accepted) {
        await this.connection.transaction(async manager => {
          await manager.save(submission);
          await manager.save(submissionDetail);
          await manager.update(HackAttemptEntity, challenge.id, {
            state: HackState.Queued,
            replay: true,
            targetRevision: submission.judgeResultRevision,
            taskId: null,
            worker: null,
            leaseUntil: null,
            runs: 0
          });
        });
        return false;
      }
      const recheckError =
        challenge &&
        [
          SubmissionStatus.CompilationError,
          SubmissionStatus.ConfigurationError,
          SubmissionStatus.JudgementFailed,
          SubmissionStatus.SystemError
        ].includes(progress.status);
      if (recheckError) {
        Object.assign(progress, challenge.regularResult, {
          status: challenge.verdict,
          score: challenge.effectiveScore ?? 0,
          isFirstAccepted: false
        });
      }

      submission.status = progress.status;
      submission.score = progress.score;
      submission.extraTestsRevision = progress.extraTests?.version ?? null;
      submission.totalOccupiedTime = progress.totalOccupiedTime;

      if (Number.isFinite(submission.totalOccupiedTime)) {
        this.metricSubmissionJudgeTime.observe(submission.totalOccupiedTime);
      }

      const timeAndMemory = this.problemTypeFactoryService
        .type(problem.type)
        .getTimeAndMemoryUsedFromFinishedSubmissionProgress(submissionDetail.result);
      submission.timeUsed = submission.remote ? submission.remote.time : timeAndMemory.timeUsed;
      // Local results and summary columns use KiB; original remote metadata is retained in bytes.
      submission.memoryUsed = submission.remote
        ? submission.remote.memory == null
          ? null
          : Math.ceil(submission.remote.memory / 1024)
        : timeAndMemory.memoryUsed;

      // Save the judge-owned result before adding the UI-only first-accept marker.
      await this.connection.transaction(async transactionalEntityManager => {
        await transactionalEntityManager.save(submission);
        await transactionalEntityManager.save(submissionDetail);
        if (challenge) {
          await transactionalEntityManager.update(
            HackAttemptEntity,
            challenge.id,
            recheckError
              ? { recheckFailed: true }
              : { regularResult: progress, effectiveScore: progress.score, recheckFailed: false }
          );
        }
      });

      logger.log(`Submission ${submission.id} finished with status ${submission.status}`);

      const firstAccepted = await this.onSubmissionUpdated(oldSubmission, submission);
      progress.isFirstAccepted = !submission.remote?.historical && firstAccepted;
      return true;
    };

    // Two pending submissions for the same user/problem may finish together. Serialize
    // their Accepted transition so the existing accepted-problem counter identifies one first AC.
    if (progress.status === SubmissionStatus.Accepted) {
      return await this.lockService.lock(
        `finishAcceptedSubmission_${submission.submitterId}_${submission.problemId}`,
        finishSubmission
      );
    }
    return await finishSubmission();
  }

  /**
   * @return `false` means the task is canceled.
   */
  async onTaskProgress(taskId: string, progress: SubmissionProgress): Promise<boolean> {
    const submission = await this.findSubmissionByTaskId(taskId);
    if (!submission) {
      logger.warn(`Invalid task Id ${taskId} of task progress, maybe there's a too-early rejudge?`);
      return false;
    }

    const finished = progress.progressType === SubmissionProgressType.Finished;

    // Don't lock the problem if not finished since we don't modify the database.
    // eslint-disable-next-line @typescript-eslint/no-shadow
    return await this.lockSubmission(submission, finished, async (submission, problem?) => {
      if (!submission || submission.taskId !== taskId) {
        logger.warn(`Invalid task Id ${taskId} of task progress, maybe there's a too-early rejudge?`);
        return false;
      }

      // First update database, then report progress
      if (finished) {
        const extraTests = this.judgeQueueService.extraTestDispatcher;
        const extraTestsVersion = progress.extraTests?.version ?? progress.extraTestsVersion;
        if (
          extraTests &&
          isExtraTestSubmission(problem, submission) &&
          (progress.status === SubmissionStatus.Accepted || extraTestsVersion)
        ) {
          const saved = await this.lockService.lock(extraTestLock(problem.id), async () => {
            const version = await extraTests.currentVersion(problem.id);
            if (extraTestsVersion === version) return await this.onSubmissionFinished(submission, problem, progress);
            await this.judgeSubmission(submission);
            return false;
          });
          if (!saved) return true;
        } else if (!(await this.onSubmissionFinished(submission, problem, progress))) {
          return true;
        }
      }

      await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Progress, progress);
      return true;
    });
  }

  async getOrdinaryJudgeData(problem: ProblemEntity) {
    const [judgeInfo] = await this.problemService.getProblemPreprocessedJudgeInfo(problem);
    const testData = await this.problemService.getProblemFiles(problem, ProblemFileType.TestData);
    return {
      problemType: problem.type,
      judgeInfo,
      samples:
        judgeInfo && "runSamples" in judgeInfo && judgeInfo.runSamples
          ? (await this.problemService.getProblemSamples(problem)).slice(
              0,
              this.configService.config.resourceLimit.problemSamplesToRun
            )
          : null,
      testData: Object.fromEntries(testData.map(problemFile => [problemFile.filename, problemFile.uuid]))
    };
  }

  async buildSubmissionTaskInfo(
    problem: ProblemEntity,
    submissionDetail: SubmissionDetailEntity
  ): Promise<SubmissionTaskExtraInfo> {
    return {
      ...(await this.getOrdinaryJudgeData(problem)),
      submissionContent: submissionDetail.content,
      file: this.problemTypeFactoryService.type(problem.type).shouldUploadAnswerFile()
        ? {
            uuid: submissionDetail.fileUuid,
            url: await this.fileService.signDownloadLink({
              uuid: submissionDetail.fileUuid,
              downloadFilename: null,
              noExpire: true,
              signFor: MinioSignFor.Judge
            })
          }
        : null
    };
  }

  async getTaskToBeSentToJudgeByTaskId(taskId: string, priotity: number): Promise<JudgeTask<SubmissionTaskExtraInfo>> {
    try {
      const submission = await this.findSubmissionByTaskId(taskId);
      if (!submission) return null;

      const submissionDetail = await this.getSubmissionDetail(submission);

      return await this.problemService.lockProblemById(submission.problemId, "Read", async problem => {
        if (!problem) return null;
        const info = await this.buildSubmissionTaskInfo(problem, submissionDetail);
        info.extraTests = await this.judgeQueueService.extraTestDispatcher?.forSubmission(problem, submission, info);
        return new JudgeTask<SubmissionTaskExtraInfo>(
          submission.taskId,
          JudgeTaskType.Submission,
          JudgeTaskPriorityType.High,
          priotity,
          info
        );
      });
    } catch (e) {
      logger.error(`Error in getTaskById("${taskId}"): ${e}`);
      return null;
    }
  }

  /**
   * Lock a submission and its problem (optionally). Ensure the submission's `taskId` is not changed and its problem exists.
   */
  async lockSubmission<T>(
    submission: SubmissionEntity,
    lockProblem: boolean,
    callback: (submission: SubmissionEntity, problem?: ProblemEntity) => Promise<T>
  ): Promise<T> {
    if (lockProblem) {
      return await this.problemService.lockProblemById(submission.problemId, "Read", async problem => {
        if (!problem) return await callback(null);
        return await this.lockService.lock(
          `Submission_${submission.id}`,
          async () => await callback(await this.findSubmissionById(submission.id), problem)
        );
      });
    }
    return await this.lockService.lock(
      `Submission_${submission.id}`,
      async () => await callback(await this.findSubmissionById(submission.id))
    );
  }

  async getUserProblemAcceptedSubmissionCount(
    userId: number,
    problemId: number,
    transaction?: EntityManager
  ): Promise<number> {
    const repository = transaction ? transaction.getRepository(SubmissionEntity) : this.submissionRepository;
    return await repository.countBy({
      submitterId: userId,
      problemId,
      status: SubmissionStatus.Accepted
    });
  }

  async getRecentlyFinishedFirstAccepted(submissionId: number): Promise<boolean | null> {
    return await this.submissionProgressService.getRecentlyFinishedFirstAccepted(submissionId);
  }

  async getUserLatestSubmissionByProblems(
    user: UserEntity,
    problems: ProblemEntity[],
    acceptedOnly?: boolean
  ): Promise<Map<number, SubmissionEntity>> {
    if (problems.length === 0) return new Map();

    const queryBuilder = this.submissionRepository
      .createQueryBuilder()
      .select("MAX(id)", "id")
      .where("submitterId = :submitterId", { submitterId: user.id })
      .andWhere("problemId IN (:...problemIds)", { problemIds: problems.map(problem => problem.id) })
      .groupBy("problemId");
    const queryResult: { id: string }[] = await (acceptedOnly
      ? queryBuilder.andWhere("status = :status", { status: SubmissionStatus.Accepted })
      : queryBuilder.andWhere("status != :status", { status: SubmissionStatus.Pending })
    ).getRawMany();
    const submissionIds = queryResult.map(result => Number(result.id));
    const submissions = await this.findSubmissionsByExistingIds(submissionIds);
    return new Map(submissions.map(submission => [submission.problemId, submission]));
  }

  async problemHasAnySubmission(problem: ProblemEntity): Promise<boolean> {
    return (
      (await this.submissionRepository.countBy({
        problemId: problem.id
      })) !== 0
    );
  }

  /**
   * Cancel pending submissions when a problem is deleted.
   */
  async onDeleteProblem(problemId: number): Promise<void> {
    const pendingSubmissions = await this.submissionRepository
      .createQueryBuilder()
      .select()
      .where("problemId = :problemId", { problemId })
      .andWhere("taskId IS NOT NULL")
      .getMany();
    await Promise.all(
      pendingSubmissions.map(async submission => {
        this.judgeGateway.cancelTask(submission.taskId);
        await this.submissionProgressService.emitSubmissionEvent(submission.id, SubmissionEventType.Deleted);
      })
    );
  }

  /**
   * Do some cleanups AFTER a problem is deleted.
   */
  async onProblemDeleted(problemId: number): Promise<void> {
    await this.submissionStatisticsService.onProblemDeleted(problemId);
  }
}
