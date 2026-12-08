import { Controller, Post, Body, BadRequestException, Inject, forwardRef } from "@nestjs/common";
import { ApiOperation, ApiBearerAuth, ApiTags } from "@nestjs/swagger";

import { Recaptcha } from "@nestlab/google-recaptcha";

import { CurrentUser } from "@/common/user.decorator";
import { UserEntity } from "@/user/user.entity";
import { ProblemService, ProblemPermissionType } from "@/problem/problem.service";
import { UserService } from "@/user/user.service";
import { UserPrivilegeService, UserPrivilegeType } from "@/user/user-privilege.service";
import { ConfigService } from "@/config/config.service";
import { ProblemEntity } from "@/problem/problem.entity";
import { AuditLogObjectType, AuditService } from "@/audit/audit.service";
import { FileService } from "@/file/file.service";
import { ProblemTypeFactoryService } from "@/problem-type/problem-type-factory.service";
import { ContestPermissionType, ContestService } from "@/contest/contest.service";
import { ContestEntity } from "@/contest/contest.entity";
import { ContestSubmissionState } from "@/contest/contest-submission-state.enum";
import { SiteSettingService } from "@/site-setting/site-setting.service";
import { GroupService } from "@/group/group.service";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import { SubmissionStatus } from "./submission-status.enum";
import { ContestSubmissionPhase, SubmissionEntity } from "./submission.entity";
import { SubmissionStatisticsService } from "./submission-statistics.service";
import { SubmissionProgressService } from "./submission-progress.service";
import { SubmissionProgressGateway, SubmissionProgressSubscriptionType } from "./submission-progress.gateway";
import { SubmissionPermissionType, SubmissionService } from "./submission.service";

import {
  SubmitRequestDto,
  SubmitResponseDto,
  SubmitResponseError,
  QuerySubmissionRequestDto,
  QuerySubmissionResponseDto,
  QuerySubmissionResponseError,
  SubmissionBasicMetaDto,
  SubmissionMetaDto,
  GetSubmissionDetailRequestDto,
  GetSubmissionDetailResponseDto,
  GetSubmissionDetailResponseError,
  DownloadSubmissionFileRequestDto,
  DownloadSubmissionFileResponseDto,
  DownloadSubmissionFileResponseError,
  QuerySubmissionStatisticsRequestDto,
  QuerySubmissionStatisticsResponseDto,
  QuerySubmissionStatisticsResponseError,
  RejudgeSubmissionRequestDto,
  RejudgeSubmissionResponseDto,
  RejudgeSubmissionResponseError,
  CancelSubmissionRequestDto,
  CancelSubmissionResponseDto,
  CancelSubmissionResponseError,
  SetSubmissionPublicRequestDto,
  SetSubmissionPublicResponseDto,
  SetSubmissionPublicResponseError,
  DeleteSubmissionRequestDto,
  DeleteSubmissionResponseDto,
  DeleteSubmissionResponseError
} from "./dto";

@ApiTags("Submission")
@Controller("submission")
export class SubmissionController {
  constructor(
    private readonly submissionService: SubmissionService,
    private readonly problemService: ProblemService,
    private readonly problemTypeFactoryService: ProblemTypeFactoryService,
    private readonly userService: UserService,
    private readonly userPrivilegeService: UserPrivilegeService,
    private readonly configService: ConfigService,
    private readonly siteSettingService: SiteSettingService,
    private readonly submissionProgressGateway: SubmissionProgressGateway,
    private readonly submissionProgressService: SubmissionProgressService,
    private readonly submissionStatisticsService: SubmissionStatisticsService,
    private readonly auditService: AuditService,
    private readonly fileService: FileService,
    @Inject(forwardRef(() => ContestService))
    private readonly contestService: ContestService,
    @Inject(forwardRef(() => GroupService))
    private readonly groupService: GroupService
  ) {}

  private getHiddenSubmissionStatus(): SubmissionStatus {
    return "Submitted" as SubmissionStatus;
  }

  private sanitizeNoiSubmissionMeta<T extends SubmissionBasicMetaDto>(meta: T): T {
    return {
      ...meta,
      remote: undefined,
      score: null,
      status: this.getHiddenSubmissionStatus(),
      timeUsed: null,
      memoryUsed: null
    };
  }

  private sanitizeNoiSubmissionProgress(): SubmissionProgress {
    return {
      progressType: SubmissionProgressType.Finished,
      status: this.getHiddenSubmissionStatus(),
      score: null
    };
  }

  private async shouldHideSubmissionTestcaseDetails(
    currentUser: UserEntity,
    submission: SubmissionEntity,
    problem: ProblemEntity,
    hasPrivilege: boolean
  ): Promise<boolean> {
    const preference = await this.siteSettingService.getPreference();

    if (!preference.security.hideSubmissionTestcaseDetailsForNormalUsers) return false;
    if (!currentUser) return true;
    if (currentUser.isAdmin) return false;
    if (hasPrivilege) return false;

    const canModifyProblem = await this.problemService.userHasPermission(
      currentUser,
      problem,
      ProblemPermissionType.Modify,
      hasPrivilege
    );

    if (canModifyProblem) return false;

    return true;
  }

  private sanitizeSubmissionTestcaseDetails(progress: SubmissionProgress): SubmissionProgress {
    if (!progress) return progress;

    const sanitizeTestcaseResult = (testcaseResult: unknown): unknown => {
      if (!testcaseResult || typeof testcaseResult !== "object") return testcaseResult;

      const sanitized = { ...(testcaseResult as Record<string, unknown>) };
      delete sanitized.input;
      delete sanitized.output;
      delete sanitized.userOutput;

      if (sanitized.testcaseInfo && typeof sanitized.testcaseInfo === "object") {
        const testcaseInfo = { ...(sanitized.testcaseInfo as Record<string, unknown>) };
        delete testcaseInfo.inputFile;
        delete testcaseInfo.outputFile;
        delete testcaseInfo.userOutputFilename;
        sanitized.testcaseInfo = testcaseInfo;
      }

      return sanitized;
    };

    return {
      ...progress,
      testcaseResult:
        progress.testcaseResult &&
        Object.fromEntries(
          Object.entries(progress.testcaseResult).map(([testcaseHash, testcaseResult]) => [
            testcaseHash,
            sanitizeTestcaseResult(testcaseResult)
          ])
        )
    };
  }

  private async shouldHideNoiSubmissionResult(
    currentUser: UserEntity,
    submission: SubmissionEntity,
    contest?: ContestEntity
  ): Promise<boolean> {
    if (!submission.contestId) return false;
    const relatedContest = contest || (await this.contestService.findContestById(submission.contestId));
    if (relatedContest?.groupIds) return await this.contestService.shouldHideNoiResult(currentUser, relatedContest);
    if (currentUser && (await this.groupService.isGroupAdminOfUser(currentUser.id, submission.submitterId)))
      return false;
    if (!relatedContest) return false;
    return await this.contestService.shouldHideNoiResult(currentUser, relatedContest);
  }

  @Recaptcha()
  @ApiOperation({
    summary: "Submit code to a problem.",
    description: "Recaptcha required."
  })
  @ApiBearerAuth()
  @Post("submit")
  async submit(@CurrentUser() currentUser: UserEntity, @Body() request: SubmitRequestDto): Promise<SubmitResponseDto> {
    if (!currentUser)
      return {
        error: SubmitResponseError.PERMISSION_DENIED
      };

    return await this.problemService.lockProblemById<SubmitResponseDto>(request.problemId, "Read", async problem => {
      if (!problem)
        return {
          error: SubmitResponseError.NO_SUCH_PROBLEM
        };

      const submitTime = new Date();
      let contestPhase: ContestSubmissionPhase = null;
      if (request.contestId != null) {
        const contest = await this.contestService.findContestById(request.contestId);
        if (!contest) return { error: SubmitResponseError.NO_SUCH_CONTEST };

        if (!(await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.View)))
          return { error: SubmitResponseError.PERMISSION_DENIED };

        if (!request.contestProblemIndex || contest.problemIds[request.contestProblemIndex - 1] !== problem.id)
          return { error: SubmitResponseError.NO_SUCH_PROBLEM };

        contestPhase = this.contestService.getSubmissionPhase(contest, submitTime);
        if (!contestPhase) {
          const state = this.contestService.getSubmissionState(contest, submitTime);
          return {
            error:
              state === ContestSubmissionState.Cooldown
                ? SubmitResponseError.POST_CONTEST_SUBMISSION_NOT_OPEN
                : SubmitResponseError.CONTEST_NOT_RUNNING
          };
        }
        if (
          contest.groupIds &&
          !(await this.contestService.canSubmitInContest(currentUser, contest, contestPhase, submitTime))
        )
          return { error: SubmitResponseError.PERMISSION_DENIED };
      } else {
        // TODO: add "submit" permission
        if (!(await this.problemService.userHasPermission(currentUser, problem, ProblemPermissionType.View)))
          return {
            error: SubmitResponseError.PERMISSION_DENIED
          };
      }

      const [, submittable] = await this.problemService.getProblemJudgeInfo(problem);
      if (!submittable)
        return {
          error: SubmitResponseError.PERMISSION_DENIED
        };

      const [validationError, fileErrorOrUploadRequest, submission] = await this.submissionService.createSubmission(
        currentUser,
        problem,
        request.content,
        request.uploadInfo,
        request.contestId,
        request.contestProblemIndex,
        contestPhase,
        submitTime
      );

      if (validationError && validationError.length > 0) throw new BadRequestException(validationError);

      // If file upload is required
      if (typeof fileErrorOrUploadRequest === "string")
        return {
          error: fileErrorOrUploadRequest as SubmitResponseError
        };
      else if (fileErrorOrUploadRequest)
        return {
          signedUploadRequest: fileErrorOrUploadRequest
        };

      // Submitted successfully
      return {
        submissionId: submission.id
      };
    });
  }

  @ApiOperation({
    summary: "Query the submissions."
  })
  @ApiBearerAuth()
  @Post("querySubmission")
  async querySubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QuerySubmissionRequestDto
  ): Promise<QuerySubmissionResponseDto> {
    let filterProblem: ProblemEntity = null;
    if (request.problemId || request.problemDisplayId) {
      filterProblem = request.problemId
        ? await this.problemService.findProblemById(request.problemId)
        : await this.problemService.findProblemByDisplayId(request.problemDisplayId);
      if (!filterProblem)
        return {
          error: QuerySubmissionResponseError.NO_SUCH_PROBLEM
        };
    }

    let filterContest: ContestEntity = null;
    if (request.contestId) {
      filterContest = await this.contestService.findContestById(request.contestId);
      if (!filterContest)
        return {
          error: QuerySubmissionResponseError.NO_SUCH_CONTEST
        };

      if (request.contestProblemIndex && !filterContest.problemIds[request.contestProblemIndex - 1])
        return {
          error: QuerySubmissionResponseError.NO_SUCH_PROBLEM
        };
    }

    let filterSubmitter: UserEntity = null;
    if (request.submitter) {
      filterSubmitter = await this.userService.findUserByUsername(request.submitter);
      if (!filterSubmitter)
        return {
          error: QuerySubmissionResponseError.NO_SUCH_USER
        };
    }

    if (!currentUser) {
      return { error: QuerySubmissionResponseError.PERMISSION_DENIED };
    }

    const managedMemberIds = currentUser.isAdmin ? [] : await this.groupService.getManagedMemberIds(currentUser.id);
    const problemIdForPermission = filterProblem?.id ?? filterContest?.problemIds?.[request.contestProblemIndex - 1];
    const canViewOtherSubmissions = await this.submissionService.canViewOtherSubmissions(
      currentUser,
      filterContest,
      problemIdForPermission
    );
    const canViewAllContestSubmissions =
      !!filterContest?.groupIds && (await this.contestService.canViewAllContestSubmissions(currentUser, filterContest));
    const allowedSubmitterIds = currentUser.isAdmin ? null : Array.from(new Set([currentUser.id, ...managedMemberIds]));

    const hasViewProblemPermission =
      filterProblem &&
      (await this.problemService.userHasPermission(currentUser, filterProblem, ProblemPermissionType.View));
    const hasViewContestPermission =
      filterContest &&
      (await this.contestService.userHasPermission(currentUser, filterContest, ContestPermissionType.View));
    if (filterContest && !hasViewContestPermission)
      return {
        error: QuerySubmissionResponseError.PERMISSION_DENIED
      };

    const hideFilterContestResult =
      filterContest &&
      (filterContest.groupIds || managedMemberIds.length === 0) &&
      (await this.contestService.shouldHideNoiResult(currentUser, filterContest));
    if (hideFilterContestResult) {
      if (!currentUser || (filterSubmitter && filterSubmitter.id !== currentUser.id)) {
        return {
          error: QuerySubmissionResponseError.PERMISSION_DENIED
        };
      }
      filterSubmitter = currentUser;
    }

    const restrictedContests = await this.contestService.getContestAccessRestriction(currentUser);
    const lockedContest =
      filterContest && restrictedContests.some(restrictedContest => restrictedContest.id === filterContest.id);
    if (lockedContest) {
      if (filterSubmitter && filterSubmitter.id !== currentUser.id) {
        return {
          error: QuerySubmissionResponseError.PERMISSION_DENIED
        };
      }
      filterSubmitter = currentUser;
    }

    const visibleContests = currentUser.isAdmin
      ? []
      : filterContest
      ? [filterContest]
      : (await this.contestService.queryContests(currentUser, 0, Number.MAX_SAFE_INTEGER, false))[0];
    const contestScope = currentUser.isAdmin
      ? undefined
      : await this.contestService.getRegisteredContestSubmissionScope(currentUser, visibleContests);
    if (
      !canViewOtherSubmissions &&
      !contestScope?.monitored.length &&
      allowedSubmitterIds &&
      filterSubmitter &&
      !allowedSubmitterIds.includes(filterSubmitter.id)
    )
      return { error: QuerySubmissionResponseError.PERMISSION_DENIED };

    let otherSubmissionContestIds: number[];
    if (canViewOtherSubmissions && !currentUser.isAdmin) {
      if (filterContest) otherSubmissionContestIds = [filterContest.id];
      else {
        otherSubmissionContestIds = visibleContests
          .filter(contest => this.contestService.isEnded(contest))
          .map(contest => contest.id);
      }
    }
    const queryResult = await this.submissionService.querySubmissions(
      filterProblem ? filterProblem.id : null,
      filterContest ? filterContest.id : null,
      filterContest ? request.contestProblemIndex : null,
      filterSubmitter ? filterSubmitter.id : null,
      request.codeLanguage,
      hideFilterContestResult ? null : request.status,
      request.minId,
      request.maxId,
      request.takeCount > this.configService.config.queryLimit.submissions
        ? this.configService.config.queryLimit.submissions
        : request.takeCount,
      allowedSubmitterIds,
      otherSubmissionContestIds,
      currentUser.id,
      !filterProblem || !!hasViewProblemPermission,
      contestScope
    );

    const submissionMetas: SubmissionMetaDto[] = new Array(queryResult.result.length);
    const [problems, submitters] = await Promise.all([
      this.problemService.findProblemsByExistingIds(queryResult.result.map(submission => submission.problemId)),
      this.userService.findUsersByExistingIds(queryResult.result.map(submission => submission.submitterId))
    ]);
    const pendingSubmissionIds: number[] = [];
    await Promise.all(
      queryResult.result.map(async (_, i) => {
        const submission = queryResult.result[i];
        const titleLocale = problems[i].locales.includes(request.locale) ? request.locale : problems[i].locales[0];

        const submissionMeta: SubmissionMetaDto = {
          id: submission.id,
          remote: this.submissionService.getRemoteMeta(submission),
          isPublic: submission.isPublic,
          contestId: submission.contestId,
          contestProblemIndex: submission.contestProblemIndex,
          contestPhase: submission.contestPhase,
          codeLanguage: submission.codeLanguage,
          answerSize: submission.answerSize,
          score: submission.score,
          status: submission.status,
          submitTime: submission.submitTime,
          problem: await this.problemService.getProblemMeta(problems[i]),
          problemTitle: await this.problemService.getProblemLocalizedTitle(problems[i], titleLocale),
          submitter: await this.userService.getUserMeta(submitters[i], currentUser),
          timeUsed: submission.timeUsed,
          memoryUsed: submission.memoryUsed
        };
        const hideNoiResult = await this.shouldHideNoiSubmissionResult(currentUser, submission, filterContest);
        submissionMetas[i] = hideNoiResult ? this.sanitizeNoiSubmissionMeta(submissionMeta) : submissionMeta;

        // For progress reporting
        const progress =
          submission.status === SubmissionStatus.Pending &&
          (await this.submissionProgressService.getPendingSubmissionProgress(submission.id));

        if (progress) {
          submissionMetas[i].progressType = progress.progressType;
        }

        if (submission.status === SubmissionStatus.Pending && !hideNoiResult) {
          pendingSubmissionIds.push(submission.id);
        }
      })
    );

    return {
      submissions: submissionMetas,
      permissionViewOthers: canViewOtherSubmissions || canViewAllContestSubmissions,
      progressSubscriptionKey:
        pendingSubmissionIds.length === 0
          ? null
          : this.submissionProgressGateway.encodeSubscription({
              type: SubmissionProgressSubscriptionType.Meta,
              viewerId: currentUser.id,
              submissionIds: pendingSubmissionIds
            }),
      hasSmallerId: queryResult.hasSmallerId,
      hasLargerId: queryResult.hasLargerId
    };
  }

  @ApiOperation({
    summary: "Get the meta, content and result of a submission."
  })
  @ApiBearerAuth()
  @Post("getSubmissionDetail")
  async getSubmissionDetail(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetSubmissionDetailRequestDto
  ): Promise<GetSubmissionDetailResponseDto> {
    const submission = await this.submissionService.findSubmissionById(Number(request.submissionId));
    if (!submission)
      return {
        error: GetSubmissionDetailResponseError.NO_SUCH_SUBMISSION
      };

    const [problem, hasPrivilege] = await Promise.all([
      this.problemService.findProblemById(submission.problemId),
      this.userPrivilegeService.userHasPrivilege(currentUser, UserPrivilegeType.ManageProblem)
    ]);

    const restrictedContests = await this.contestService.getContestAccessRestriction(currentUser);
    if (
      restrictedContests.length > 0 &&
      (!submission.contestId ||
        submission.submitterId !== currentUser.id ||
        !restrictedContests.some(contest => contest.id === submission.contestId))
    )
      return {
        error: GetSubmissionDetailResponseError.PERMISSION_DENIED
      };

    if (
      !(await this.submissionService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.View,
        problem,
        hasPrivilege
      ))
    )
      return {
        error: GetSubmissionDetailResponseError.PERMISSION_DENIED
      };
    const titleLocale = problem.locales.includes(request.locale) ? request.locale : problem.locales[0];
    const pending = submission.status === SubmissionStatus.Pending;

    const [
      submitter,
      submissionDetail,
      progress,
      recentlyFinishedFirstAccepted,
      permissionRejudge,
      permissionCancel,
      permissionDelete
    ] = await Promise.all([
      this.userService.findUserById(submission.submitterId),
      this.submissionService.getSubmissionDetail(submission),
      pending ? this.submissionProgressService.getPendingSubmissionProgress(submission.id) : null,
      pending ? null : this.submissionProgressService.getRecentlyFinishedFirstAccepted(submission.id),
      this.submissionService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.Rejudge,
        problem,
        hasPrivilege
      ),
      this.submissionService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.Cancel,
        problem,
        hasPrivilege
      ),
      this.submissionService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.Delete,
        problem,
        hasPrivilege
      )
    ]);

    const meta: SubmissionMetaDto = {
      id: submission.id,
      remote: this.submissionService.getRemoteMeta(submission),
      isPublic: submission.isPublic,
      contestId: submission.contestId,
      contestProblemIndex: submission.contestProblemIndex,
      contestPhase: submission.contestPhase,
      codeLanguage: submission.codeLanguage,
      answerSize: submission.answerSize,
      score: submission.score,
      status: submission.status,
      submitTime: submission.submitTime,
      problem: await this.problemService.getProblemMeta(problem),
      problemTitle: await this.problemService.getProblemLocalizedTitle(problem, titleLocale),
      submitter: await this.userService.getUserMeta(submitter, currentUser),
      timeUsed: submission.timeUsed,
      memoryUsed: submission.memoryUsed
    };
    const hideNoiResult = await this.shouldHideNoiSubmissionResult(currentUser, submission);
    const hideTestcaseDetails = await this.shouldHideSubmissionTestcaseDetails(
      currentUser,
      submission,
      problem,
      hasPrivilege
    );

    const storedProgress =
      recentlyFinishedFirstAccepted == null
        ? submissionDetail.result
        : { ...submissionDetail.result, isFirstAccepted: recentlyFinishedFirstAccepted };
    const rawProgress = progress || storedProgress;

    const visibleMeta = hideNoiResult ? this.sanitizeNoiSubmissionMeta(meta) : meta;
    const visibleProgress = hideNoiResult
      ? this.sanitizeNoiSubmissionProgress()
      : hideTestcaseDetails
      ? this.sanitizeSubmissionTestcaseDetails(rawProgress)
      : rawProgress;
    const watchChanges = !hideNoiResult && (await this.submissionService.watchesExtraTests(problem, submission));

    return {
      meta: visibleMeta,
      content: submissionDetail.content,
      progress: visibleProgress,
      progressSubscriptionKey:
        (!pending && !watchChanges) || hideNoiResult
          ? null
          : this.submissionProgressGateway.encodeSubscription({
              type: SubmissionProgressSubscriptionType.Detail,
              viewerId: currentUser.id,
              submissionIds: [submission.id],
              watchChanges: watchChanges || undefined,
              hideTestcaseDetailsSubmissionIds: hideTestcaseDetails ? [submission.id] : []
            }),
      permissionRejudge,
      permissionCancel,
      permissionSetPublic: false,
      permissionDelete
    };
  }

  @ApiOperation({
    summary: "Get the meta, content and result of a submission."
  })
  @ApiBearerAuth()
  @Post("downloadSubmissionFile")
  async downloadSubmissionFile(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DownloadSubmissionFileRequestDto
  ): Promise<DownloadSubmissionFileResponseDto> {
    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: DownloadSubmissionFileResponseError.NO_SUCH_SUBMISSION
      };

    const restrictedContests = await this.contestService.getContestAccessRestriction(currentUser);
    if (
      restrictedContests.length > 0 &&
      (!submission.contestId ||
        submission.submitterId !== currentUser.id ||
        !restrictedContests.some(contest => contest.id === submission.contestId))
    )
      return {
        error: DownloadSubmissionFileResponseError.PERMISSION_DENIED
      };

    if (!(await this.submissionService.userHasPermission(currentUser, submission, SubmissionPermissionType.View)))
      return {
        error: DownloadSubmissionFileResponseError.PERMISSION_DENIED
      };

    const submissionDetail = await this.submissionService.getSubmissionDetail(submission);
    if (!submissionDetail.fileUuid)
      return {
        error: DownloadSubmissionFileResponseError.NO_SUCH_FILE
      };

    return {
      url: await this.fileService.signProxyDownloadLink({
        uuid: submissionDetail.fileUuid,
        downloadFilename: request.filename
      })
    };
  }

  @ApiOperation({
    summary: "Query a problem's submission statistics, i.e. the ranklist of each user's best submissions"
  })
  @ApiBearerAuth()
  @Post("querySubmissionStatistics")
  async querySubmissionStatistics(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QuerySubmissionStatisticsRequestDto
  ): Promise<QuerySubmissionStatisticsResponseDto> {
    if (request.takeCount > this.configService.config.queryLimit.submissionStatistics)
      return {
        error: QuerySubmissionStatisticsResponseError.TAKE_TOO_MANY
      };

    let problem: ProblemEntity;
    if (request.problemId) problem = await this.problemService.findProblemById(request.problemId);
    if (request.problemDisplayId) problem = await this.problemService.findProblemByDisplayId(request.problemDisplayId);
    if (!problem)
      return {
        error: QuerySubmissionStatisticsResponseError.NO_SUCH_PROBLEM
      };

    if (
      !this.problemTypeFactoryService.type(problem.type).enableStatistics() ||
      !(await this.problemService.userHasPermission(currentUser, problem, ProblemPermissionType.View))
    )
      return {
        error: QuerySubmissionStatisticsResponseError.PERMISSION_DENIED
      };

    const titleLocale = problem.locales.includes(request.locale) ? request.locale : problem.locales[0];

    const canViewOtherStats = await this.submissionService.canViewOtherSubmissions(currentUser, undefined, problem.id);
    const visibleContests =
      currentUser && !currentUser.isAdmin
        ? (await this.contestService.queryContests(currentUser, 0, Number.MAX_SAFE_INTEGER, false))[0].filter(contest =>
            contest.problemIds.includes(problem.id)
          )
        : [];
    const contestScope =
      currentUser && !currentUser.isAdmin
        ? await this.contestService.getRegisteredContestSubmissionScope(currentUser, visibleContests)
        : undefined;
    const statistics = currentUser?.isAdmin
      ? this.submissionStatisticsService.querySubmissionStatisticsAndCount(
          problem,
          request.statisticsType,
          request.skipCount,
          request.takeCount
        )
      : currentUser
      ? this.submissionStatisticsService.queryVisibleStatistics(
          problem.id,
          request.statisticsType,
          request.skipCount,
          request.takeCount,
          [currentUser.id, ...(await this.groupService.getManagedMemberIds(currentUser.id))],
          canViewOtherStats,
          visibleContests.filter(contest => this.contestService.isEnded(contest)).map(contest => contest.id),
          contestScope
        )
      : Promise.resolve<[SubmissionEntity[], number]>([[], 0]);
    const [[submissions, count], scores, problemTitle] = await Promise.all([
      statistics,
      this.submissionStatisticsService.querySubmissionScoreStatistics(problem),
      this.problemService.getProblemLocalizedTitle(problem, titleLocale)
    ]);

    const submissionMetas: SubmissionMetaDto[] = new Array(submissions.length);
    const submitters = await this.userService.findUsersByExistingIds(
      submissions.map(submission => submission.submitterId)
    );

    await Promise.all(
      submissions.map(async (submission, i) => {
        submissionMetas[i] = {
          id: submission.id,
          remote: this.submissionService.getRemoteMeta(submission),
          isPublic: submission.isPublic,
          codeLanguage: submission.codeLanguage,
          answerSize: submission.answerSize,
          score: submission.score,
          status: submission.status,
          submitTime: submission.submitTime,
          problem: await this.problemService.getProblemMeta(problem),
          problemTitle,
          submitter: await this.userService.getUserMeta(submitters[i], currentUser),
          timeUsed: submission.timeUsed,
          memoryUsed: submission.memoryUsed
        };
      })
    );

    return {
      submissions: submissionMetas,
      scores,
      count
    };
  }

  @ApiOperation({
    summary: "Rejudge a submission."
  })
  @ApiBearerAuth()
  @Post("rejudgeSubmission")
  async rejudgeSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: RejudgeSubmissionRequestDto
  ): Promise<RejudgeSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: RejudgeSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: RejudgeSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (!(await this.submissionService.userHasPermission(currentUser, submission, SubmissionPermissionType.Rejudge)))
      return {
        error: RejudgeSubmissionResponseError.PERMISSION_DENIED
      };

    const isPreviouslyPending = !!submission.taskId;
    const previousStatus = submission.status;
    const previousScore = submission.score;

    await this.submissionService.rejudgeSubmission(submission);

    await this.auditService.log("submission.rejudge", AuditLogObjectType.Submission, submission.id, {
      isPreviouslyPending,
      previousStatus,
      previousScore
    });

    return {};
  }

  @ApiOperation({
    summary:
      "Cancel a submission if it is running. Cancel a non-running submission will result in not error and no effect."
  })
  @ApiBearerAuth()
  @Post("cancelSubmission")
  async cancelSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: CancelSubmissionRequestDto
  ): Promise<CancelSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: CancelSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: CancelSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (!(await this.submissionService.userHasPermission(currentUser, submission, SubmissionPermissionType.Cancel)))
      return {
        error: CancelSubmissionResponseError.PERMISSION_DENIED
      };

    const { taskId } = submission;

    await this.submissionService.cancelSubmission(submission);

    await this.auditService.log("submission.cancel", AuditLogObjectType.Submission, submission.id, {
      taskId
    });

    return {};
  }

  @ApiOperation({
    summary: "Set if a submission is public or not."
  })
  @ApiBearerAuth()
  @Post("setSubmissionPublic")
  async setSubmissionPublic(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SetSubmissionPublicRequestDto
  ): Promise<SetSubmissionPublicResponseDto> {
    if (!currentUser)
      return {
        error: SetSubmissionPublicResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: SetSubmissionPublicResponseError.NO_SUCH_SUBMISSION
      };

    if (
      !(await this.submissionService.userHasPermission(
        currentUser,
        submission,
        SubmissionPermissionType.ManagePublicness
      ))
    )
      return {
        error: SetSubmissionPublicResponseError.PERMISSION_DENIED
      };

    if (submission.isPublic === request.isPublic) return {};
    await this.submissionService.setSubmissionPublic(submission, request.isPublic);

    await this.auditService.log(
      request.isPublic ? "submission.set_public" : "submission.set_non_public",
      AuditLogObjectType.Submission,
      submission.id
    );

    return {};
  }

  @ApiOperation({
    summary: "Delete a submission."
  })
  @ApiBearerAuth()
  @Post("deleteSubmission")
  async deleteSubmission(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: DeleteSubmissionRequestDto
  ): Promise<DeleteSubmissionResponseDto> {
    if (!currentUser)
      return {
        error: DeleteSubmissionResponseError.PERMISSION_DENIED
      };

    const submission = await this.submissionService.findSubmissionById(request.submissionId);
    if (!submission)
      return {
        error: DeleteSubmissionResponseError.NO_SUCH_SUBMISSION
      };

    if (!(await this.submissionService.userHasPermission(currentUser, submission, SubmissionPermissionType.Delete)))
      return {
        error: DeleteSubmissionResponseError.PERMISSION_DENIED
      };

    const submissionDetail = await this.submissionService.getSubmissionDetail(submission);

    await this.submissionService.deleteSubmission(submission);

    await this.auditService.log("submission.delete", AuditLogObjectType.Submission, submission.id, {
      problemId: submission.problemId,
      submitterId: submission.submitterId,
      submissionContent: submissionDetail.content
    });

    return {};
  }
}
