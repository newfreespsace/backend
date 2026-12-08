import { Body, Controller, Inject, Post, forwardRef } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";

import { CurrentUser } from "@/common/user.decorator";
import { removeProblemTitlePrefix } from "@/common/problem-title";
import { DiscussionService } from "@/discussion/discussion.service";
import { GroupService } from "@/group/group.service";
import { ProblemPermissionType, ProblemService } from "@/problem/problem.service";
import { ProblemFileType } from "@/problem/problem-file.entity";
import { SubmissionStatus } from "@/submission/submission-status.enum";
import { SubmissionService } from "@/submission/submission.service";
import { UserEntity } from "@/user/user.entity";
import { UserService } from "@/user/user.service";

import { ContestPermissionType, ContestService } from "./contest.service";
import { ContestSubmissionState } from "./contest-submission-state.enum";
import { ContestRanklistScope } from "./contest-player.entity";
import {
  SaveContestParticipationRequestDto,
  SaveContestParticipationResponseDto
} from "./dto/save-contest-participation.dto";

import {
  GetContestRanklistRequestDto,
  GetContestRanklistResponseDto,
  GetContestRanklistResponseError,
  GetContestRequestDto,
  GetContestResponseDto,
  GetContestResponseError,
  QueryContestsRequestDto,
  QueryContestsResponseDto,
  QueryContestsResponseError,
  QueryContestsByProblemIdDto,
  QueryContestsByProblemIdResponseDto,
  SaveContestRequestDto,
  SaveContestResponseDto,
  GetContestProblemRequestDto,
  GetContestProblemResponseDto,
  GetContestProblemResponseError,
  SaveContestResponseError
} from "./dto";

@ApiTags("Contest")
@Controller("contest")
export class ContestController {
  constructor(
    @Inject(forwardRef(() => ContestService))
    private readonly contestService: ContestService,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    @Inject(forwardRef(() => ProblemService))
    private readonly problemService: ProblemService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissionService: SubmissionService,
    @Inject(forwardRef(() => DiscussionService))
    private readonly discussionService: DiscussionService,
    @Inject(forwardRef(() => GroupService))
    private readonly groupService: GroupService
  ) {}

  @Post("queryContests")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Query contests." })
  async queryContests(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QueryContestsRequestDto
  ): Promise<QueryContestsResponseDto> {
    const restrictedContests = await this.contestService.getContestAccessRestriction(currentUser);
    if (restrictedContests.length > 0) {
      const contests = restrictedContests.slice(request.skipCount, request.skipCount + request.takeCount);
      return {
        count: restrictedContests.length,
        result: contests.map(contest => this.contestService.getContestListMeta(contest)),
        permissions: {
          createContest: false,
          filterNonpublic: false
        }
      };
    }

    const [contests, count] = await this.contestService.queryContests(
      currentUser,
      request.skipCount,
      request.takeCount,
      request.nonpublic
    );
    if (count === -1) return { error: QueryContestsResponseError.PERMISSION_DENIED };

    const canCreate = await this.contestService.userHasPermission(currentUser, null, ContestPermissionType.Create);
    return {
      count,
      result: contests.map(contest => this.contestService.getContestListMeta(contest)),
      permissions: {
        createContest: canCreate,
        filterNonpublic: canCreate
      }
    };
  }

  @Post("queryContestsByProblemId")
  @ApiOkResponse({ type: QueryContestsByProblemIdResponseDto })
  async queryContestsByProblemId(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: QueryContestsByProblemIdDto
  ): Promise<QueryContestsByProblemIdResponseDto> {
    return await this.contestService.queryContestsByProblemId(currentUser, request);
  }

  @Post("getContest")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get contest detail." })
  async getContest(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetContestRequestDto
  ): Promise<GetContestResponseDto> {
    const contest = await this.contestService.findContestById(request.contestId);
    if (!contest) return { error: GetContestResponseError.NO_SUCH_CONTEST };
    const registeredContest = !!contest.groupIds;
    const viewPermission = registeredContest ? ContestPermissionType.ViewAnnouncement : ContestPermissionType.View;
    if (!(await this.contestService.userHasPermission(currentUser, contest, viewPermission)))
      return { error: GetContestResponseError.PERMISSION_DENIED };

    const manage = await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.Manage);
    const viewRanklist = await this.contestService.userHasPermission(
      currentUser,
      contest,
      ContestPermissionType.ViewRanklist
    );
    const viewStatistics = await this.contestService.userHasPermission(
      currentUser,
      contest,
      ContestPermissionType.ViewStatistics
    );
    const viewContent =
      !registeredContest ||
      (await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.View));
    const unveiled = viewContent && this.contestService.isUnveiled(contest, currentUser);
    const submissionState = this.contestService.getSubmissionState(contest);
    const ranklistScope =
      submissionState === ContestSubmissionState.PostContest
        ? ContestRanklistScope.Combined
        : ContestRanklistScope.Official;
    if (unveiled && ranklistScope === ContestRanklistScope.Combined)
      await this.contestService.ensureCombinedRanklist(contest);

    const [holder, group, groups, admins, problems, registration, activeParticipants, canViewAllSubmissions] =
      await Promise.all([
        this.userService.findUserById(contest.holderId),
        contest.groupId ? this.groupService.findGroupById(contest.groupId) : null,
        registeredContest ? this.groupService.findGroupsByExistingIds(contest.groupIds) : null,
        this.userService.findUsersByExistingIds(contest.adminIds),
        unveiled
          ? this.contestService.getContestProblems(contest, request.locale, currentUser, viewStatistics, ranklistScope)
          : [],
        registeredContest ? this.contestService.getRegistration(currentUser, contest) : null,
        registeredContest && manage && this.contestService.isRunning(contest)
          ? this.contestService.getActiveParticipants(contest)
          : null,
        registeredContest && this.contestService.canViewAllContestSubmissions(currentUser, contest)
      ]);

    return {
      meta:
        registeredContest && !unveiled
          ? this.contestService.getContestListMeta(contest)
          : this.contestService.getContestMeta(contest),
      holder: await this.userService.getUserMeta(holder, currentUser),
      group: group && (await this.groupService.getGroupMeta(group)),
      groups: groups
        ? await Promise.all(groups.filter(Boolean).map(item => this.groupService.getGroupMeta(item)))
        : undefined,
      activeParticipants: activeParticipants
        ? await Promise.all(
            activeParticipants.filter(Boolean).map(user => this.userService.getUserMeta(user, currentUser))
          )
        : undefined,
      admins: await Promise.all(admins.filter(Boolean).map(admin => this.userService.getUserMeta(admin, currentUser))),
      problems,
      permissions: {
        manage,
        viewRanklist,
        viewStatistics,
        unveiled,
        canSubmit: registeredContest
          ? await this.contestService.canSubmitInContest(
              currentUser,
              contest,
              this.contestService.getSubmissionPhase(contest)
            )
          : submissionState === ContestSubmissionState.Official ||
            submissionState === ContestSubmissionState.PostContest,
        canViewSubmissions: registeredContest ? unveiled || canViewAllSubmissions : undefined,
        canJoin: registeredContest && !registration && (await this.contestService.canRegister(currentUser, contest)),
        canCancelRegistration: !!registration && new Date() < contest.startTime,
        withdrawn: !!registration?.withdrawnAt,
        submissionState,
        postContestOpensAt: this.contestService.getPostContestSubmissionOpenTime(contest)
      }
    };
  }

  @Post("saveContestParticipation")
  @ApiBearerAuth()
  @ApiOkResponse({ type: SaveContestParticipationResponseDto })
  async saveContestParticipation(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SaveContestParticipationRequestDto
  ): Promise<SaveContestParticipationResponseDto> {
    const error = await this.contestService.saveParticipation(currentUser, request);
    return error ? { error } : {};
  }

  @Post("saveContest")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Create or update a contest." })
  async saveContest(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: SaveContestRequestDto
  ): Promise<SaveContestResponseDto> {
    const result = await this.contestService.saveContest(currentUser, request);
    if (typeof result === "string") return { error: SaveContestResponseError[result] };
    return { contestId: result.id };
  }

  @Post("getContestRanklist")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get contest ranklist." })
  async getContestRanklist(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetContestRanklistRequestDto
  ): Promise<GetContestRanklistResponseDto> {
    const contest = await this.contestService.findContestById(request.contestId);
    if (!contest) return { error: GetContestRanklistResponseError.NO_SUCH_CONTEST };
    if (!(await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.ViewRanklist)))
      return { error: GetContestRanklistResponseError.PERMISSION_DENIED };
    const ranklistScope = request.ranklistScope || ContestRanklistScope.Official;
    if (ranklistScope === ContestRanklistScope.Combined && !this.contestService.isEnded(contest))
      return { error: GetContestRanklistResponseError.PERMISSION_DENIED };
    const official = ranklistScope === ContestRanklistScope.Official;
    const now = new Date();
    const settled = official ? await this.contestService.finalizeOfficialRanklist(contest, now) : contest;
    if (!official) await this.contestService.ensureCombinedRanklist(settled);
    const rankedContest = official ? this.contestService.getOfficialRanklistContest(settled) : settled;
    const officialRanklistStatus = official ? this.contestService.getOfficialRanklistStatus(settled, now) : undefined;

    return {
      meta: { ...this.contestService.getContestMeta(rankedContest), problemIds: settled.problemIds },
      problems: await this.contestService.getContestProblems(
        rankedContest,
        request.locale,
        currentUser,
        false,
        ranklistScope
      ),
      rows: await this.contestService.getRanklistRows(settled, currentUser, ranklistScope),
      ranklistScope,
      officialRanklistStatus,
      officialRanklistReviewEndsAt: officialRanklistStatus
        ? this.contestService.getOfficialRanklistReviewEnd(rankedContest)
        : undefined
    };
  }

  @Post("getContestProblem")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get problem in contest." })
  async getContestProblem(
    @CurrentUser() currentUser: UserEntity,
    @Body() request: GetContestProblemRequestDto
  ): Promise<GetContestProblemResponseDto> {
    const { contestId, pid } = request;

    const contest = await this.contestService.findContestById(contestId);
    if (!contest) return { error: GetContestProblemResponseError.NO_SUCH_CONTEST };

    if (!(await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.View))) {
      return { error: GetContestProblemResponseError.PERMISSION_DENIED };
    }

    const problemId = contest.problemIds[pid - 1];
    if (!problemId) return { error: GetContestProblemResponseError.NO_SUCH_PROBLEM };

    const isManager = await this.contestService.userHasPermission(currentUser, contest, ContestPermissionType.Manage);

    const unveiled = this.contestService.isUnveiled(contest, currentUser);

    if (!unveiled) {
      return { error: GetContestProblemResponseError.CONTEST_NOT_STARTED };
    }

    const problem = await this.problemService.findProblemById(problemId);
    if (!problem) return { error: GetContestProblemResponseError.NO_SUCH_PROBLEM };

    const canViewProblemStatistics = await this.problemService.userHasPermission(
      currentUser,
      problem,
      ProblemPermissionType.Modify
    );

    const { locale } = request;
    const resultLocale = problem.locales.includes(locale) ? locale : problem.locales[0];
    const [[judgeInfo, submittable], hackEnabled] = await Promise.all([
      this.problemService.getProblemPreprocessedJudgeInfo(problem),
      this.problemService.isHackEnabled(problem)
    ]);
    const [lastSubmission, lastAcceptedSubmission] = currentUser
      ? await Promise.all([
          this.submissionService
            .getUserLatestSubmissionByProblems(currentUser, [problem], false)
            .then(map => map.get(problem.id)),
          this.submissionService
            .getUserLatestSubmissionByProblems(currentUser, [problem], true)
            .then(map => map.get(problem.id))
        ])
      : [null, null];
    const hideNoiResult = await this.contestService.shouldHideNoiResult(currentUser, contest);
    const submissionState = this.contestService.getSubmissionState(contest);
    const ranklistScope =
      submissionState === ContestSubmissionState.PostContest
        ? ContestRanklistScope.Combined
        : ContestRanklistScope.Official;
    if (ranklistScope === ContestRanklistScope.Combined) await this.contestService.ensureCombinedRanklist(contest);
    const contestProblems = await this.contestService.getContestProblems(
      contest,
      locale,
      currentUser,
      false,
      ranklistScope
    );
    const effectiveLastAcceptedSubmission =
      lastSubmission && lastSubmission.status === SubmissionStatus.Accepted ? lastSubmission : lastAcceptedSubmission;
    const lastSubmissionMeta = lastSubmission && (await this.submissionService.getSubmissionBasicMeta(lastSubmission));
    const lastAcceptedSubmissionMeta =
      effectiveLastAcceptedSubmission &&
      (await this.submissionService.getSubmissionBasicMeta(effectiveLastAcceptedSubmission));

    return {
      contest: this.contestService.getContestMeta(contest),
      pid,
      problems: contestProblems,
      problem: {
        meta: await this.contestService.getProblemMetaForContest(problem, canViewProblemStatistics),
        localizedContentsOfLocale: {
          locale: resultLocale,
          title: removeProblemTitlePrefix(await this.problemService.getProblemLocalizedTitle(problem, resultLocale)),
          contentSections: await this.problemService.getProblemLocalizedContent(problem, resultLocale)
        },
        samples: await this.problemService.getProblemSamples(problem),
        additionalFiles: await this.problemService.listProblemFiles(problem, ProblemFileType.AdditionalFile, true),
        judgeInfo,
        submittable,
        hackEnabled,
        discussionCount: await this.discussionService.getDiscussionCountOfProblem(problem),
        permissionOfCurrentUser: await this.problemService.getUserPermissions(currentUser, problem),
        lastSubmission: currentUser
          ? {
              lastSubmission: hideNoiResult
                ? lastSubmissionMeta && {
                    ...lastSubmissionMeta,
                    status: "Submitted" as any, // eslint-disable-line @typescript-eslint/no-explicit-any
                    score: null,
                    timeUsed: null,
                    memoryUsed: null
                  }
                : lastSubmissionMeta,
              lastAcceptedSubmission: hideNoiResult ? null : lastAcceptedSubmissionMeta
            }
          : {}
      },
      permissions: {
        manageContest: isManager,
        running: this.contestService.isRunning(contest),
        ended: this.contestService.isEnded(contest),
        canGoToProblemSet: !!currentUser?.isAdmin || (this.contestService.isEnded(contest) && problem.isPublic),
        canSubmit: contest.groupIds
          ? await this.contestService.canSubmitInContest(
              currentUser,
              contest,
              this.contestService.getSubmissionPhase(contest)
            )
          : submissionState === ContestSubmissionState.Official ||
            submissionState === ContestSubmissionState.PostContest,
        submissionState,
        postContestOpensAt: this.contestService.getPostContestSubmissionOpenTime(contest)
      }
    };
  }
}
