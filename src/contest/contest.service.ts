import { ForbiddenException, Inject, Injectable, NotFoundException, forwardRef } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { In, IsNull, LessThanOrEqual, MoreThan, Not, Repository } from "typeorm";

import { Locale } from "@/common/locale.type";
import { removeProblemTitlePrefix } from "@/common/problem-title";
import { GroupService } from "@/group/group.service";
import { HackAttemptEntity, HackState } from "@/hack/hack.entity";
import { ProblemEntity } from "@/problem/problem.entity";
import { ProblemPermissionType, ProblemService } from "@/problem/problem.service";
import { ContestSubmissionPhase, SubmissionEntity } from "@/submission/submission.entity";
import { SubmissionStatus } from "@/submission/submission-status.enum";
import { UserEntity } from "@/user/user.entity";
import { UserPrivilegeService, UserPrivilegeType } from "@/user/user-privilege.service";
import { UserService } from "@/user/user.service";

import { ContestEntity, ContestType } from "./contest.entity";
import { ContestParticipantEntity } from "./contest-participant.entity";
import {
  ContestParticipationAction,
  ContestParticipationError,
  SaveContestParticipationRequestDto
} from "./dto/save-contest-participation.dto";
import { ContestSubmissionState } from "./contest-submission-state.enum";
import { ContestPlayerEntity, ContestPlayerScoreDetail, ContestRanklistScope } from "./contest-player.entity";

import { ProblemMetaDto } from "@/problem/dto";

import {
  ContestMetaDto,
  ContestProblemDto,
  ContestRanklistRowDto,
  OfficialRanklistStatus,
  QueryContestsByProblemIdDto,
  QueryContestsByProblemIdResponseDto,
  SaveContestRequestDto
} from "./dto";

export enum ContestPermissionType {
  ViewAnnouncement = "ViewAnnouncement",
  View = "View",
  Manage = "Manage",
  Create = "Create",
  ViewRanklist = "ViewRanklist",
  ViewStatistics = "ViewStatistics"
}

export const POST_CONTEST_SUBMISSION_DELAY_MS = 10 * 60 * 1000;
export const OFFICIAL_RANKLIST_REVIEW_SECONDS = 2 * 60 * 60;
const NON_RANKED_STATUSES = [SubmissionStatus.Pending, SubmissionStatus.Canceled];

export interface RegisteredContestSubmissionScope {
  userId: number;
  accessible: number[];
  monitored: number[];
}

@Injectable()
export class ContestService {
  constructor(
    @InjectRepository(ContestEntity)
    private readonly contestRepository: Repository<ContestEntity>,
    @InjectRepository(ContestPlayerEntity)
    private readonly contestPlayerRepository: Repository<ContestPlayerEntity>,
    @InjectRepository(SubmissionEntity)
    private readonly submissionRepository: Repository<SubmissionEntity>,
    @Inject(forwardRef(() => ProblemService))
    private readonly problemService: ProblemService,
    @Inject(forwardRef(() => UserService))
    private readonly userService: UserService,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    @Inject(forwardRef(() => GroupService))
    private readonly groupService: GroupService,
    @InjectRepository(ContestParticipantEntity)
    private readonly participantRepository: Repository<ContestParticipantEntity>
  ) {}

  async findContestById(contestId: number): Promise<ContestEntity> {
    return await this.contestRepository.findOneBy({ id: contestId });
  }

  async getProblemMetaForContest(problem: ProblemEntity, includeStatistics?: boolean): Promise<ProblemMetaDto> {
    const meta = await this.problemService.getProblemMeta(problem, includeStatistics);
    Reflect.deleteProperty(meta, "displayId");
    Reflect.deleteProperty(meta, "isPublic");
    return meta;
  }

  async userHasPermission(user: UserEntity, contest: ContestEntity, type: ContestPermissionType): Promise<boolean> {
    if (type === ContestPermissionType.Create)
      return !!user && (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem));

    const manageContest = await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem);
    const manage =
      !!user && (user.isAdmin || manageContest || contest.holderId === user.id || contest.adminIds.includes(user.id));
    if (type === ContestPermissionType.Manage) return manage;

    if (contest.groupIds) {
      const proctor = await this.isContestProctor(user, contest);
      const registration = await this.getRegistration(user, contest);
      const ended = this.isEnded(contest);
      const participant = !!registration && (ended || !registration.withdrawnAt);
      const view = manage || (contest.isPublic && (proctor || participant));
      switch (type) {
        case ContestPermissionType.ViewAnnouncement:
          return view || (contest.isPublic && !ended && (await this.isInContestGroup(user, contest)));
        case ContestPermissionType.View:
          return view;
        case ContestPermissionType.ViewRanklist:
          return (
            view && (manage || ended || (this.isRunning(contest) && (proctor || contest.type === ContestType.ACM)))
          );
        case ContestPermissionType.ViewStatistics:
          return view && (manage || ended || (proctor && this.isRunning(contest)) || !contest.hideStatistics);
        default:
          return false;
      }
    }

    const view = await this.canViewContest(user, contest, manage);
    const groupAdmin =
      (type === ContestPermissionType.ViewRanklist || type === ContestPermissionType.ViewStatistics) &&
      !!user &&
      !!contest.groupId &&
      (await this.groupService.isGroupAdmin(user.id, contest.groupId));

    switch (type) {
      case ContestPermissionType.ViewAnnouncement:
      case ContestPermissionType.View:
        return view;
      case ContestPermissionType.ViewRanklist:
        return (
          view &&
          (manage ||
            (groupAdmin && this.isRunning(contest)) ||
            this.isEnded(contest) ||
            (contest.type === ContestType.ACM && this.isRunning(contest)))
        );
      case ContestPermissionType.ViewStatistics:
        return (
          view &&
          (manage || (groupAdmin && this.isRunning(contest)) || this.isEnded(contest) || !contest.hideStatistics)
        );
      default:
        return false;
    }
  }

  async shouldHideNoiResult(user: UserEntity, contest: ContestEntity): Promise<boolean> {
    if (contest.type !== ContestType.NOI || !this.isRunning(contest)) return false;
    if (contest.groupIds) return !(await this.canViewAllContestSubmissions(user, contest));
    if (user && contest.groupId && (await this.groupService.isGroupAdmin(user.id, contest.groupId))) return false;
    return !(await this.userHasPermission(user, contest, ContestPermissionType.Manage));
  }

  private async canViewContest(user: UserEntity, contest: ContestEntity, manage: boolean): Promise<boolean> {
    if (manage) return true;
    if (!contest.isPublic) return false;
    if (!contest.groupId) return true;
    return !!user && !!(await this.groupService.findGroupMembership(user.id, contest.groupId));
  }

  private async isInContestGroup(user: UserEntity, contest: ContestEntity): Promise<boolean> {
    if (!user) return false;
    const groupIds = await this.groupService.getGroupIdsByUserId(user.id);
    return contest.groupIds.some(id => groupIds.includes(id));
  }

  async isContestProctor(user: UserEntity, contest: ContestEntity): Promise<boolean> {
    if (!user || !contest.groupIds || !contest.isPublic) return false;
    const groupIds = await this.groupService.getAdminGroupIdsByUserId(user.id);
    return contest.groupIds.some(id => groupIds.includes(id));
  }

  async canViewAllContestSubmissions(user: UserEntity, contest: ContestEntity): Promise<boolean> {
    return (
      !!contest.groupIds &&
      ((await this.userHasPermission(user, contest, ContestPermissionType.Manage)) ||
        (await this.isContestProctor(user, contest)))
    );
  }

  async getRegistration(user: UserEntity, contest: ContestEntity): Promise<ContestParticipantEntity | null> {
    if (!user || !contest.groupIds) return null;
    return await this.participantRepository.findOneBy({ contestId: contest.id, userId: user.id });
  }

  async canRegister(user: UserEntity, contest: ContestEntity, now = new Date()): Promise<boolean> {
    return (
      !!user &&
      !!contest.groupIds &&
      contest.isPublic &&
      !this.isEnded(contest, now) &&
      !(await this.canViewAllContestSubmissions(user, contest)) &&
      (await this.isInContestGroup(user, contest))
    );
  }

  async canSubmitInContest(
    user: UserEntity,
    contest: ContestEntity,
    phase: ContestSubmissionPhase | null,
    submittedAt = new Date()
  ): Promise<boolean> {
    if (!phase) return false;
    if (!contest.groupIds) return await this.userHasPermission(user, contest, ContestPermissionType.View);
    if (!contest.isPublic || (await this.canViewAllContestSubmissions(user, contest))) return false;
    const registration = await this.getRegistration(user, contest);
    return (
      !!registration &&
      registration.joinedAt <= submittedAt &&
      (phase === ContestSubmissionPhase.PostContest ||
        !registration.withdrawnAt ||
        submittedAt < registration.withdrawnAt)
    );
  }

  async saveParticipation(
    user: UserEntity,
    request: SaveContestParticipationRequestDto
  ): Promise<ContestParticipationError | undefined> {
    const { Join, Cancel } = ContestParticipationAction;
    const { NO_SUCH_CONTEST, PERMISSION_DENIED, REGISTRATION_CLOSED, SCHEDULE_CONFLICT, NOT_REGISTERED } =
      ContestParticipationError;
    if (!user) return PERMISSION_DENIED;

    return await this.contestRepository.manager.transaction("READ COMMITTED", async manager => {
      const contest = await manager.findOne(ContestEntity, {
        where: { id: request.contestId },
        lock: { mode: "pessimistic_write" }
      });
      if (!contest) return NO_SUCH_CONTEST;
      if (!contest.groupIds) return PERMISSION_DENIED;
      const selfService = request.action === Join || request.action === Cancel;
      const userId = selfService ? user.id : request.userId;
      if (!userId || (selfService && request.userId != null && request.userId !== user.id)) return PERMISSION_DENIED;
      if (!selfService && !(await this.userHasPermission(user, contest, ContestPermissionType.Manage)))
        return PERMISSION_DENIED;

      // Serialize registrations for the same user, including requests for different contests.
      if (!(await manager.findOne(UserEntity, { where: { id: userId }, lock: { mode: "pessimistic_write" } })))
        return NOT_REGISTERED;
      const participants = manager.getRepository(ContestParticipantEntity);
      const key = { contestId: contest.id, userId };
      const registration = await participants.findOneBy(key);
      const now = new Date();

      if (request.action === Join) {
        if (registration?.withdrawnAt || this.isEnded(contest, now)) return REGISTRATION_CLOSED;
        if (registration) return undefined;
        if (!(await this.canRegister(user, contest, now))) return PERMISSION_DENIED;
        const conflict = await participants
          .createQueryBuilder("registration")
          .innerJoin("registration.contest", "contest")
          .where("registration.userId = :userId AND registration.withdrawnAt IS NULL", { userId })
          .andWhere("contest.startTime < :endTime AND contest.endTime > :startTime", contest)
          .getCount();
        if (conflict) return SCHEDULE_CONFLICT;
        await participants.insert({ ...key, joinedAt: now });
        return undefined;
      }

      if (request.action === Cancel) {
        if (now >= contest.startTime) return REGISTRATION_CLOSED;
        if (registration) await participants.delete(key);
        return undefined;
      }

      if (!registration) return NOT_REGISTERED;
      if (registration.withdrawnAt) return undefined;
      if (!this.isRunning(contest, now)) return REGISTRATION_CLOSED;
      await participants.update(key, { withdrawnAt: now });
      return undefined;
    });
  }

  async getActiveParticipants(contest: ContestEntity): Promise<UserEntity[]> {
    const records = await this.participantRepository.findBy({ contestId: contest.id, withdrawnAt: IsNull() });
    return await this.userService.findUsersByExistingIds(records.map(record => record.userId));
  }

  async getRegisteredContestSubmissionScope(
    user: UserEntity,
    contests: ContestEntity[]
  ): Promise<RegisteredContestSubmissionScope> {
    const modern = contests.filter(contest => contest.groupIds);
    const permissions = await Promise.all(
      modern.map(async contest => ({
        id: contest.id,
        view: await this.userHasPermission(user, contest, ContestPermissionType.View),
        monitor: await this.canViewAllContestSubmissions(user, contest)
      }))
    );
    return {
      userId: user.id,
      accessible: permissions.filter(item => item.view).map(item => item.id),
      monitored: permissions.filter(item => item.monitor).map(item => item.id)
    };
  }

  async queryContests(
    user: UserEntity,
    skipCount: number,
    takeCount: number,
    nonpublic: boolean
  ): Promise<[ContestEntity[], number]> {
    const canViewNonpublic = await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem);
    if (nonpublic && !canViewNonpublic) return [[], -1];
    const groupIds = user ? await this.groupService.getGroupIdsByUserId(user.id) : [];

    const all = await this.contestRepository.find({
      order: {
        startTime: "DESC",
        id: "DESC"
      }
    });
    const registrations =
      user && all.some(contest => contest.groupIds) ? await this.participantRepository.findBy({ userId: user.id }) : [];
    const registered = new Map(registrations.map(record => [record.contestId, record]));
    const adminGroupIds =
      user && all.some(contest => contest.groupIds) ? await this.groupService.getAdminGroupIdsByUserId(user.id) : [];
    const visible = all.filter(contest =>
      nonpublic
        ? !contest.isPublic
        : canViewNonpublic ||
          this.isVisibleInListSync(user, contest, groupIds, adminGroupIds, registered.get(contest.id))
    );
    return [visible.slice(skipCount, skipCount + takeCount), visible.length];
  }

  async queryContestsByProblemId(
    user: UserEntity,
    request: QueryContestsByProblemIdDto
  ): Promise<QueryContestsByProblemIdResponseDto> {
    const problem = await this.problemService.findProblemById(request.problemId);
    if (!problem) throw new NotFoundException(`problem ${request.problemId} not found`);
    if (!(await this.problemService.userHasPermission(user, problem, ProblemPermissionType.View))) {
      throw new ForbiddenException("permission denied");
    }

    const contests = await this.contestRepository.find({
      order: {
        startTime: "DESC",
        id: "DESC"
      }
    });
    const referencedContests = contests.filter(contest => contest.problemIds.includes(request.problemId));
    const visibility = await Promise.all(
      referencedContests.map(contest => this.userHasPermission(user, contest, ContestPermissionType.View))
    );

    return {
      references: referencedContests
        .filter((_, index) => visibility[index])
        .map(contest => ({
          contestId: contest.id,
          contestTitle: contest.title
        }))
    };
  }

  private isManagerSync(user: UserEntity, contest: ContestEntity): boolean {
    return !!user && (user.isAdmin || contest.holderId === user.id || contest.adminIds.includes(user.id));
  }

  async getActiveGroupContestsForUser(user: UserEntity, includeUpcoming = false): Promise<ContestEntity[]> {
    if (!user) return [];
    const groupIds = await this.groupService.getGroupIdsByUserId(user.id);
    const now = new Date();
    const running = {
      isPublic: true,
      endTime: MoreThan(now),
      ...(includeUpcoming ? {} : { startTime: LessThanOrEqual(now) })
    };
    const candidates = await this.contestRepository.find({
      where: [
        { ...running, groupIds: Not(IsNull()) },
        ...(groupIds.length ? [{ ...running, groupId: In(groupIds), groupIds: IsNull() }] : [])
      ],
      order: { startTime: "ASC", id: "ASC" }
    });
    const registrations = candidates.some(contest => contest.groupIds)
      ? await this.participantRepository.findBy({ userId: user.id, withdrawnAt: IsNull() })
      : [];
    const registered = new Set(registrations.map(record => record.contestId));
    return candidates.filter(
      contest => !contest.groupIds || registered.has(contest.id) || contest.groupIds.some(id => groupIds.includes(id))
    );
  }

  async getContestAccessRestriction(user: UserEntity): Promise<ContestEntity[]> {
    if (!user) return [];
    if (user.isAdmin || (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem))) {
      return [];
    }
    const active = await this.getActiveGroupContestsForUser(user);
    return await this.getRestrictedContests(user, active);
  }

  async getContestRestrictionSchedule(user: UserEntity): Promise<{ active: ContestEntity[]; nextChangeAt?: Date }> {
    if (user.isAdmin || (await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem))) {
      return { active: [] };
    }
    const now = new Date();
    const candidates = await this.getActiveGroupContestsForUser(user, true);
    const active = await this.getRestrictedContests(
      user,
      candidates.filter(contest => this.isRunning(contest, now))
    );
    const upcoming = await this.getRestrictedContests(
      user,
      candidates.filter(contest => contest.startTime > now)
    );
    const timestamps = [...active.map(contest => +contest.endTime), ...upcoming.map(contest => +contest.startTime)];
    return { active, nextChangeAt: timestamps.length ? new Date(Math.min(...timestamps)) : undefined };
  }

  private async getRestrictedContests(user: UserEntity, active: ContestEntity[]): Promise<ContestEntity[]> {
    if (!active.length) return [];
    const adminGroups = await this.groupService.getAdminGroupIdsByUserId(user.id);
    const legacyExempt =
      adminGroups.length > 0 || active.some(contest => !contest.groupIds && this.isManagerSync(user, contest));
    return active.filter(contest =>
      contest.groupIds
        ? !this.isManagerSync(user, contest) && !contest.groupIds.some(id => adminGroups.includes(id))
        : !legacyExempt
    );
  }

  private isVisibleInListSync(
    user: UserEntity,
    contest: ContestEntity,
    groupIds: number[],
    adminGroupIds: number[],
    registration?: ContestParticipantEntity
  ): boolean {
    if (this.isManagerSync(user, contest)) return true;
    if (!contest.isPublic) return false;
    if (contest.groupIds) {
      if (contest.groupIds.some(id => adminGroupIds.includes(id))) return true;
      if (this.isEnded(contest)) return !!registration;
      return (!!registration && !registration.withdrawnAt) || contest.groupIds.some(id => groupIds.includes(id));
    }
    if (contest.groupId) return !!user && groupIds.includes(contest.groupId);
    return true;
  }

  getContestMeta(contest: ContestEntity): ContestMetaDto {
    return {
      id: contest.id,
      title: contest.title,
      subtitle: contest.subtitle,
      information: contest.information,
      startTime: contest.startTime,
      endTime: contest.endTime,
      type: contest.type,
      isPublic: contest.isPublic,
      hideStatistics: contest.hideStatistics,
      groupId: contest.groupId,
      groupIds: contest.groupIds ?? undefined,
      holderId: contest.holderId,
      problemIds: contest.problemIds,
      adminIds: contest.adminIds,
      rankingParams: contest.rankingParams || {}
    };
  }

  getContestListMeta(contest: ContestEntity): ContestMetaDto {
    const meta = this.getContestMeta(contest);
    if (contest.groupIds) {
      meta.problemIds = [];
      meta.rankingParams = {};
    }
    return meta;
  }

  isRunning(contest: ContestEntity, now = new Date()): boolean {
    return contest.startTime <= now && now < contest.endTime;
  }

  isEnded(contest: ContestEntity, now = new Date()): boolean {
    return now >= contest.endTime;
  }

  getPostContestSubmissionOpenTime(contest: ContestEntity): Date {
    return new Date(contest.endTime.getTime() + POST_CONTEST_SUBMISSION_DELAY_MS);
  }

  getOfficialRanklistReviewEnd(contest: ContestEntity): Date {
    return new Date(contest.endTime.getTime() + OFFICIAL_RANKLIST_REVIEW_SECONDS * 1000);
  }

  getOfficialRanklistStatus(contest: ContestEntity, now = new Date()): OfficialRanklistStatus | undefined {
    if (contest.officialRanklist) return OfficialRanklistStatus.Finalized;
    if (!this.isEnded(contest, now)) return undefined;
    return now < this.getOfficialRanklistReviewEnd(contest)
      ? OfficialRanklistStatus.Review
      : OfficialRanklistStatus.Settling;
  }

  getOfficialRanklistContest(contest: ContestEntity): ContestEntity {
    const snapshot = contest.officialRanklist;
    if (!snapshot) return contest;
    return {
      ...contest,
      startTime: new Date(snapshot.startTime),
      endTime: new Date(snapshot.endTime),
      type: snapshot.type,
      problemIds: snapshot.problemIds,
      rankingParams: snapshot.rankingParams
    };
  }

  private dueOfficialRanklists(repository: Repository<ContestEntity>, now: Date) {
    const contests = repository.createQueryBuilder("contest");
    const pendingHack = contests
      .subQuery()
      .select("1")
      .from(HackAttemptEntity, "hack")
      .innerJoin(SubmissionEntity, "target", "target.id = hack.targetSubmissionId")
      .where("hack.contestId = contest.id")
      .andWhere("hack.state IN (:...pendingHackStates)")
      .andWhere("(target.contestPhase IS NULL OR target.contestPhase = :officialPhase)")
      .andWhere("hack.createdAt < TIMESTAMPADD(SECOND, :reviewSeconds, contest.endTime)");
    return contests
      .where("contest.officialRanklist IS NULL")
      .andWhere("contest.endTime <= :latestEndTime")
      .andWhere(`NOT EXISTS ${pendingHack.getQuery()}`)
      .setParameters({
        latestEndTime: new Date(+now - OFFICIAL_RANKLIST_REVIEW_SECONDS * 1000),
        reviewSeconds: OFFICIAL_RANKLIST_REVIEW_SECONDS,
        pendingHackStates: [HackState.Queued, HackState.Running],
        officialPhase: ContestSubmissionPhase.Official
      });
  }

  async finalizeDueOfficialRanklists(now = new Date()): Promise<void> {
    const due = await this.dueOfficialRanklists(this.contestRepository, now)
      .orderBy("contest.endTime", "ASC")
      .take(10)
      .getMany();
    await Promise.all(due.map(contest => this.finalizeOfficialRanklist(contest, now)));
  }

  async finalizeOfficialRanklist(contest: ContestEntity, now = new Date()): Promise<ContestEntity> {
    if (contest.officialRanklist || now < this.getOfficialRanklistReviewEnd(contest)) return contest;
    return await this.contestRepository.manager.transaction("REPEATABLE READ", async manager => {
      const contests = manager.getRepository(ContestEntity);
      const current = await contests.findOne({ where: { id: contest.id }, lock: { mode: "pessimistic_write" } });
      if (!current || current.officialRanklist) return current ?? contest;
      const ready = await this.dueOfficialRanklists(contests, now)
        .andWhere("contest.id = :id", { id: current.id })
        .getCount();
      if (!ready) return current;

      const scope = ContestRanklistScope.Official;
      const submissions = await manager.getRepository(SubmissionEntity).findBy({
        contestId: current.id,
        status: Not(In(NON_RANKED_STATUSES))
      });
      const players = new Map<number, ContestPlayerEntity>();
      for (const submission of submissions) {
        if (!this.isRankedSubmission(current, submission, scope)) continue;
        let player = players.get(submission.submitterId);
        if (!player) {
          player = this.newRanklistPlayer(current.id, submission.submitterId, scope);
          players.set(submission.submitterId, player);
        }
        this.applySubmissionToPlayer(current, player, submission, scope);
      }
      for (const player of players.values()) this.recalculatePlayerSummary(current, player);

      const playerRepository = manager.getRepository(ContestPlayerEntity);
      await playerRepository.delete({ contestId: current.id, ranklistScope: scope });
      await playerRepository.save([...players.values()], { chunk: 100 });
      current.officialRanklist = {
        finalizedAt: now.toISOString(),
        startTime: current.startTime.toISOString(),
        endTime: current.endTime.toISOString(),
        type: current.type,
        problemIds: current.problemIds,
        rankingParams: current.rankingParams
      };
      await contests.update(current.id, { officialRanklist: current.officialRanklist });
      return current;
    });
  }

  getSubmissionState(contest: ContestEntity, now = new Date()): ContestSubmissionState {
    if (now < contest.startTime) return ContestSubmissionState.NotStarted;
    if (this.isRunning(contest, now)) return ContestSubmissionState.Official;
    if (now < this.getPostContestSubmissionOpenTime(contest)) return ContestSubmissionState.Cooldown;
    return ContestSubmissionState.PostContest;
  }

  getSubmissionPhase(contest: ContestEntity, now = new Date()): ContestSubmissionPhase | null {
    const state = this.getSubmissionState(contest, now);
    if (state === ContestSubmissionState.Official) return ContestSubmissionPhase.Official;
    if (state === ContestSubmissionState.PostContest) return ContestSubmissionPhase.PostContest;
    return null;
  }

  isUnveiled(contest: ContestEntity, user: UserEntity): boolean {
    return this.isManagerSync(user, contest) || new Date() >= contest.startTime;
  }

  async saveContest(
    user: UserEntity,
    request: SaveContestRequestDto
  ): Promise<
    | "PERMISSION_DENIED"
    | "NO_SUCH_CONTEST"
    | "EMPTY_TITLE"
    | "INVALID_TIME_RANGE"
    | "NO_SUCH_PROBLEM"
    | "GROUP_REQUIRED"
    | "NO_SUCH_GROUP"
    | "NO_SUCH_USER"
    | "SCHEDULE_CONFLICT"
    | ContestEntity
  > {
    const contest = request.contestId ? await this.findContestById(request.contestId) : new ContestEntity();
    if (request.contestId && !contest) return "NO_SUCH_CONTEST";
    if (
      !request.contestId &&
      !(await this.userHasPermission(user, contest || ({} as ContestEntity), ContestPermissionType.Create))
    )
      return "PERMISSION_DENIED";
    if (request.contestId && !(await this.userHasPermission(user, contest, ContestPermissionType.Manage)))
      return "PERMISSION_DENIED";

    if (!request.title.trim()) return "EMPTY_TITLE";

    const startTime = new Date(request.startTime);
    const endTime = new Date(request.endTime);
    if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime()) || startTime >= endTime)
      return "INVALID_TIME_RANGE";

    const uniqueProblemIds = Array.from(new Set(request.problemIds.map(Number).filter(Number.isSafeInteger)));
    const problems = await this.problemService.findProblemsByExistingIds(uniqueProblemIds);
    if (problems.some(problem => !problem)) return "NO_SUCH_PROBLEM";

    const uniqueAdminIds = Array.from(new Set(request.adminIds.map(Number).filter(Number.isSafeInteger)));
    const admins = await this.userService.findUsersByExistingIds(uniqueAdminIds);
    if (admins.some(admin => !admin)) return "NO_SUCH_USER";

    const usesRegistration = !!contest.groupIds || (!request.contestId && Array.isArray(request.groupIds));
    const groupIds = [...new Set(request.groupIds ?? (request.groupId == null ? [] : [request.groupId]))];
    if (!groupIds.length || groupIds.some(id => !Number.isSafeInteger(id) || id <= 0)) return "GROUP_REQUIRED";
    if (!usesRegistration && groupIds.length !== 1) return "GROUP_REQUIRED";
    const groupsExist = await Promise.all(groupIds.map(id => this.groupService.groupExists(id)));
    if (groupsExist.some(exists => !exists)) return "NO_SUCH_GROUP";

    contest.title = request.title.trim();
    contest.subtitle = request.subtitle || "";
    contest.information = request.information || "";
    contest.startTime = startTime;
    contest.endTime = endTime;
    contest.type = request.type;
    contest.isPublic = request.isPublic;
    contest.hideStatistics = request.hideStatistics;
    contest.groupId = usesRegistration ? null : groupIds[0];
    contest.groupIds = usesRegistration ? groupIds : null;
    contest.holderId = request.contestId ? contest.holderId : user.id;
    contest.problemIds = uniqueProblemIds;
    contest.adminIds = uniqueAdminIds;
    contest.rankingParams = Object.fromEntries(
      Object.entries(request.rankingParams || {})
        .map(([problemId, multiplier]) => [String(Number(problemId)), Number(multiplier)])
        .filter(([problemId, multiplier]) => Number(problemId) && Number.isFinite(multiplier as number))
    );

    // A concurrent finalizer owns this field. Contest edits persist only the editable settings.
    contest.officialRanklist = undefined;
    if (usesRegistration && request.contestId) {
      return await this.contestRepository.manager.transaction("READ COMMITTED", async manager => {
        const current = await manager.findOne(ContestEntity, {
          where: { id: contest.id },
          lock: { mode: "pessimistic_write" }
        });
        if (!current) return "NO_SUCH_CONTEST";
        if (+current.startTime === +startTime && +current.endTime === +endTime)
          return await manager.save(ContestEntity, contest);
        const participants = manager.getRepository(ContestParticipantEntity);
        const registrations = await participants.find({
          where: { contestId: contest.id, withdrawnAt: IsNull() },
          order: { userId: "ASC" }
        });
        const userIds = registrations.map(record => record.userId);
        if (userIds.length) {
          await manager
            .createQueryBuilder(UserEntity, "user")
            .where("user.id IN (:...userIds)", { userIds })
            .orderBy("user.id", "ASC")
            .setLock("pessimistic_write")
            .getMany();
          const conflict = await participants
            .createQueryBuilder("registration")
            .innerJoin("registration.contest", "other")
            .where("registration.userId IN (:...userIds) AND registration.withdrawnAt IS NULL", { userIds })
            .andWhere("other.id <> :contestId AND other.startTime < :endTime AND other.endTime > :startTime", {
              contestId: contest.id,
              startTime,
              endTime
            })
            .getCount();
          if (conflict) return "SCHEDULE_CONFLICT";
        }
        return await manager.save(ContestEntity, contest);
      });
    }
    return await this.contestRepository.save(contest);
  }

  async getContestProblems(
    contest: ContestEntity,
    locale: Locale,
    user: UserEntity,
    includeStatistics: boolean,
    ranklistScope = ContestRanklistScope.Official
  ): Promise<ContestProblemDto[]> {
    const problems = (await this.problemService.findProblemsByExistingIds(contest.problemIds)).filter(
      problem => problem
    );
    const player = user
      ? await this.contestPlayerRepository.findOneBy({
          contestId: contest.id,
          userId: user.id,
          ranklistScope
        })
      : null;
    const players = includeStatistics
      ? await this.contestPlayerRepository.findBy({ contestId: contest.id, ranklistScope })
      : [];
    const hideNoiResult = await this.shouldHideNoiResult(user, contest);

    return await Promise.all(
      problems.map(async problem => {
        const detail = player?.scoreDetails?.[problem.id];
        const result: ContestProblemDto = {
          meta: await this.getProblemMetaForContest(problem, includeStatistics),
          title: removeProblemTitlePrefix(
            await this.problemService.getProblemLocalizedTitle(
              problem,
              problem.locales.includes(locale) ? locale : problem.locales[0]
            )
          )
        };

        if (detail) {
          result.submissionId = detail.submissionId;
          if (hideNoiResult) {
            result.status = "Submitted";
          } else {
            result.score = detail.score;
            result.accepted = detail.accepted;
            result.unacceptedCount = detail.unacceptedCount;
            result.status =
              detail.status ||
              (detail.accepted || (contest.type !== ContestType.ACM && detail.score === 100)
                ? SubmissionStatus.Accepted
                : detail.score != null
                ? SubmissionStatus.PartiallyCorrect
                : null);
          }
        }

        if (includeStatistics) result.statistics = this.getProblemStatistics(contest, problem, players);
        return result;
      })
    );
  }

  private getProblemStatistics(
    contest: ContestEntity,
    problem: ProblemEntity,
    players: ContestPlayerEntity[]
  ): ContestProblemDto["statistics"] {
    const statistics = {
      attempt: 0,
      accepted: 0,
      partially: contest.type === ContestType.ACM ? undefined : 0
    };

    for (const player of players) {
      const detail = player.scoreDetails?.[problem.id];
      if (!detail) continue;

      statistics.attempt++;
      if (
        (contest.type === ContestType.ACM && detail.accepted) ||
        (contest.type !== ContestType.ACM &&
          (detail.status ? detail.status === SubmissionStatus.Accepted : detail.score === 100))
      )
        statistics.accepted++;
      if (contest.type !== ContestType.ACM && detail.score > 0) statistics.partially++;
    }

    return statistics;
  }

  async getRanklistRows(
    contest: ContestEntity,
    currentUser: UserEntity,
    ranklistScope = ContestRanklistScope.Official
  ): Promise<ContestRanklistRowDto[]> {
    const settled = ranklistScope === ContestRanklistScope.Official && contest.officialRanklist;
    const rankedContest = settled ? this.getOfficialRanklistContest(contest) : contest;
    const players = await this.contestPlayerRepository.find({
      where: { contestId: contest.id, ranklistScope },
      order: { id: "ASC" }
    });
    const managedMemberIds =
      !this.isEnded(contest) &&
      contest.type !== ContestType.ACM &&
      !(await this.userHasPermission(currentUser, contest, ContestPermissionType.Manage))
        ? new Set(await this.groupService.getManagedMemberIds(currentUser.id))
        : null;
    const rows = (
      await Promise.all(
        players.map(async player => {
          if (managedMemberIds && !managedMemberIds.has(player.userId)) return null;
          const user = await this.userService.findUserById(player.userId);
          if (!user || (await this.userHasPermission(user, contest, ContestPermissionType.Manage))) return null;

          const scoreDetails = this.cloneScoreDetails(player.scoreDetails);

          let { score, timeSpent } = player;

          if (rankedContest.type !== ContestType.ACM) {
            score = 0;
            let latest = 0;
            for (const [problemId, detail] of Object.entries(scoreDetails)) {
              const weightedScore = Math.round(
                (detail.score || 0) * this.getRankingMultiplier(rankedContest, problemId)
              );
              detail.weightedScore = weightedScore;
              score += weightedScore;
              const time = this.getElapsedSeconds(rankedContest, detail.submissions?.[detail.submissionId]?.time);
              latest = Math.max(latest, time);
            }
            timeSpent = latest;
          }

          return {
            rank: 0,
            user: await this.userService.getUserMeta(user, currentUser),
            score,
            timeSpent,
            scoreDetails
          };
        })
      )
    ).filter((row): row is ContestRanklistRowDto => !!row);

    rows.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.timeSpent - b.timeSpent;
    });
    rows.forEach((row, index) => (row.rank = index + 1));
    return rows;
  }

  async onSubmissionUpdated(
    oldSubmission: SubmissionEntity | null,
    submission: SubmissionEntity | null
  ): Promise<void> {
    const relatedSubmission = submission || oldSubmission;
    if (!relatedSubmission?.contestId) return;

    const contest = await this.findContestById(relatedSubmission.contestId);
    if (!contest) return;

    const affectsOfficial = [oldSubmission, submission].some(
      item => item && (!item.contestPhase || item.contestPhase === ContestSubmissionPhase.Official)
    );
    const userId = relatedSubmission.submitterId;
    await Promise.all([
      this.rebuildPlayerScore(contest, userId, ContestRanklistScope.Combined),
      affectsOfficial && !contest.officialRanklist
        ? this.contestRepository.manager.transaction(async manager => {
            const current = await manager.findOne(ContestEntity, {
              where: { id: contest.id },
              lock: { mode: "pessimistic_read" }
            });
            if (!current || current.officialRanklist) return;
            await this.rebuildPlayerScore(
              current,
              userId,
              ContestRanklistScope.Official,
              manager.getRepository(SubmissionEntity),
              manager.getRepository(ContestPlayerEntity)
            );
          })
        : undefined
    ]);
  }

  private async rebuildPlayerScore(
    contest: ContestEntity,
    userId: number,
    ranklistScope: ContestRanklistScope,
    submissionRepository = this.submissionRepository,
    playerRepository = this.contestPlayerRepository
  ): Promise<void> {
    const submissions = await submissionRepository.find({
      where: {
        contestId: contest.id,
        submitterId: userId,
        status: Not(In(NON_RANKED_STATUSES))
      },
      order: {
        submitTime: "ASC",
        id: "ASC"
      }
    });
    const validSubmissions = submissions.filter(submission =>
      this.isRankedSubmission(contest, submission, ranklistScope)
    );

    const existing = await playerRepository.findOneBy({
      contestId: contest.id,
      userId,
      ranklistScope
    });

    if (validSubmissions.length === 0) {
      if (existing) await playerRepository.remove(existing);
      return;
    }

    const player = this.newRanklistPlayer(contest.id, userId, ranklistScope);

    for (const submission of validSubmissions) {
      this.applySubmissionToPlayer(contest, player, submission, ranklistScope);
    }

    this.recalculatePlayerSummary(contest, player);
    await playerRepository.upsert(player, ["contestId", "userId", "ranklistScope"]);
  }

  private newRanklistPlayer(contestId: number, userId: number, ranklistScope: ContestRanklistScope) {
    return Object.assign(new ContestPlayerEntity(), {
      contestId,
      userId,
      ranklistScope,
      score: 0,
      timeSpent: 0,
      scoreDetails: {}
    });
  }

  async ensureCombinedRanklist(contest: ContestEntity): Promise<void> {
    const [submissions, players] = await Promise.all([
      this.submissionRepository.find({
        select: { submitterId: true },
        where: {
          contestId: contest.id,
          status: Not(In([SubmissionStatus.Pending, SubmissionStatus.Canceled]))
        }
      }),
      this.contestPlayerRepository.find({
        select: { userId: true },
        where: {
          contestId: contest.id,
          ranklistScope: ContestRanklistScope.Combined
        }
      })
    ]);
    const existingUserIds = new Set(players.map(player => player.userId));
    const missingUserIds = Array.from(new Set(submissions.map(submission => submission.submitterId))).filter(
      userId => !existingUserIds.has(userId)
    );
    await Promise.all(
      missingUserIds.map(userId => this.rebuildPlayerScore(contest, userId, ContestRanklistScope.Combined))
    );
  }

  private isRankedSubmission(
    contest: ContestEntity,
    submission: SubmissionEntity,
    ranklistScope: ContestRanklistScope
  ): boolean {
    return (
      contest.problemIds[submission.contestProblemIndex - 1] === submission.problemId &&
      (ranklistScope === ContestRanklistScope.Combined ||
        !submission.contestPhase ||
        submission.contestPhase === ContestSubmissionPhase.Official)
    );
  }

  private applySubmissionToPlayer(
    contest: ContestEntity,
    player: ContestPlayerEntity,
    submission: SubmissionEntity,
    ranklistScope: ContestRanklistScope
  ): void {
    if (!submission.contestId) return;

    const problemId = String(submission.problemId);
    const detail: ContestPlayerScoreDetail = player.scoreDetails[problemId] || {
      submissions: {}
    };
    detail.submissions = detail.submissions || {};
    detail.submissions[submission.id] = {
      submissionId: submission.id,
      status: submission.status,
      score: submission.score,
      accepted: submission.status === SubmissionStatus.Accepted,
      compiled: submission.score != null,
      time: submission.submitTime.toISOString(),
      contestPhase: submission.contestPhase || ContestSubmissionPhase.Official
    };

    if (contest.type === ContestType.IOI) this.updateIoiDetail(detail);
    else if (contest.type === ContestType.NOI) this.updateNoiDetail(detail, ranklistScope);
    else this.updateAcmDetail(detail);

    player.scoreDetails[problemId] = detail;
  }

  private updateIoiDetail(detail: ContestPlayerScoreDetail): void {
    const submissions = Object.values(detail.submissions).sort((a, b) => this.compareSubmissionSummary(a, b));
    const best = submissions.reduce((result, item) => {
      if (!result) return item;
      if ((item.score || 0) >= (result.score || 0) && (result.score || 0) < 100) return item;
      return result;
    }, null);
    detail.submissionId = best.submissionId;
    detail.status = best.status;
    detail.score = best.score || 0;
  }

  private updateNoiDetail(detail: ContestPlayerScoreDetail, ranklistScope: ContestRanklistScope): void {
    const submissions = Object.values(detail.submissions).sort((a, b) => this.compareSubmissionSummary(a, b));
    const selected =
      ranklistScope === ContestRanklistScope.Combined
        ? submissions.reduce((best, item) => ((item.score || 0) > (best.score || 0) ? item : best))
        : submissions[submissions.length - 1];
    detail.submissionId = selected.submissionId;
    detail.score = selected.score || 0;
    detail.status = selected.status;
  }

  private updateAcmDetail(detail: ContestPlayerScoreDetail): void {
    const submissions = Object.values(detail.submissions).sort((a, b) => this.compareSubmissionSummary(a, b));
    detail.accepted = false;
    detail.unacceptedCount = 0;

    const latest = submissions[submissions.length - 1];
    detail.submissionId = latest.submissionId;
    detail.status = latest.status;

    for (const item of submissions) {
      if (item.accepted) {
        detail.accepted = true;
        detail.acceptedTime = item.time;
        detail.submissionId = item.submissionId;
        detail.status = item.status;
        break;
      }
      if (item.compiled) detail.unacceptedCount++;
    }

    detail.score = detail.accepted ? 1 : 0;
  }

  private recalculatePlayerSummary(contest: ContestEntity, player: ContestPlayerEntity): void {
    player.score = 0;
    player.timeSpent = 0;
    for (const [problemId, detail] of Object.entries(player.scoreDetails)) {
      if (contest.type === ContestType.ACM) {
        if (detail.accepted) {
          player.score++;
          player.timeSpent +=
            Math.floor((new Date(detail.acceptedTime).getTime() - contest.startTime.getTime()) / 1000) +
            (detail.unacceptedCount || 0) * 20 * 60;
        }
      } else {
        player.score += Math.round((detail.score || 0) * this.getRankingMultiplier(contest, problemId));
        player.timeSpent = Math.max(
          player.timeSpent,
          this.getElapsedSeconds(contest, detail.submissions?.[detail.submissionId]?.time)
        );
      }
    }
  }

  private getElapsedSeconds(contest: ContestEntity, time?: string): number {
    if (!time) return 0;
    const elapsed = Math.floor((new Date(time).getTime() - contest.startTime.getTime()) / 1000);
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  }

  private compareSubmissionSummary(
    a: NonNullable<ContestPlayerScoreDetail["submissions"]>[string],
    b: NonNullable<ContestPlayerScoreDetail["submissions"]>[string]
  ): number {
    const timeDiff = new Date(a.time).getTime() - new Date(b.time).getTime();
    if (timeDiff !== 0) return timeDiff;
    return a.submissionId - b.submissionId;
  }

  private getRankingMultiplier(contest: ContestEntity, problemId: string): number {
    const multiplier = Number((contest.rankingParams || {})[problemId]);
    return Number.isFinite(multiplier) ? multiplier : 1;
  }

  private cloneScoreDetails(
    scoreDetails: Record<string, ContestPlayerScoreDetail>
  ): Record<string, ContestPlayerScoreDetail> {
    return Object.fromEntries(
      Object.entries(scoreDetails || {}).map(([problemId, detail]) => [
        problemId,
        {
          ...detail,
          submissions: detail.submissions ? { ...detail.submissions } : undefined
        }
      ])
    );
  }
}
