/* eslint-disable no-await-in-loop -- Preserve ordered, bounded database writes and account updates during sync. */
import { randomBytes, randomInt } from "crypto";

import { BadRequestException, ForbiddenException, Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";

import { InjectDataSource, InjectRepository } from "@nestjs/typeorm";

import { DataSource, In, Repository } from "typeorm";

import { AuditLogObjectType, AuditService } from "@/audit/audit.service";
import { ProblemJudgeInfoEntity } from "@/problem/problem-judge-info.entity";

import { RedisService } from "@/redis/redis.service";
import { LockService } from "@/redis/lock.service";
import { ConfigService } from "@/config/config.service";
import { UserService } from "@/user/user.service";
import { UserEntity } from "@/user/user.entity";
import { ProblemEntity, ProblemType } from "@/problem/problem.entity";
import { ProblemFileEntity } from "@/problem/problem-file.entity";
import { ProblemService, ProblemPermissionType } from "@/problem/problem.service";
import { ContestService, ContestPermissionType } from "@/contest/contest.service";
import { SubmissionService } from "@/submission/submission.service";
import { SubmissionEntity } from "@/submission/submission.entity";
import { SubmissionStatus } from "@/submission/submission-status.enum";

import { logger } from "@/logger";

import { RemoteAccountEntity } from "./remote-account.entity";
import { RemoteWatchEntity } from "./remote-watch.entity";
import { AtcoderLiveTarget, AtcoderSessionContext, RemotePage, RemoteProviderService } from "./remote-provider.service";
import {
  BindRemoteAccountDto,
  RemoteContextDto,
  RemoteVisibleResultDto,
  RemoteActivateDto,
  SetSubmissionMethodDto,
  SetCodeforcesCredentialsDto,
  SetAtcoderSessionDto
} from "./remote-judge.dto";
import { parseRemoteProblem, RemoteSubmission, SubmissionMethod } from "./remote-judge.types";
import { CodeforcesCredentialsService, validCodeforcesCredentials } from "./codeforces-credentials.service";
import { CodeforcesImportBufferService } from "./codeforces-import-buffer.service";
import { RemoteJudgeMonitorService } from "./remote-judge-monitor.service";
import { recentResultRevision, RemoteJudgeMetricsService } from "./remote-judge-metrics.service";
import { AtcoderSessionService, normalizeAtcoderSession } from "./atcoder-session.service";
import { ATCODER_PENDING_WORK } from "./atcoder-policy";
import { safeRemoteErrorDetails } from "./remote-error";
import {
  CODEFORCES_HISTORY_INTERVAL_MS,
  CODEFORCES_HISTORY_RESCAN_MS,
  CODEFORCES_SUBMIT_INITIAL_DELAY_MS,
  CODEFORCES_SUBMIT_POLL_INTERVAL_MS,
  CODEFORCES_SUBMIT_TRACKING_MS
} from "./codeforces-policy";

@Injectable()
export class RemoteJudgeService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval>;

  private readonly running = new Set<SubmissionMethod>();

  constructor(
    @InjectRepository(RemoteAccountEntity) private readonly accounts: Repository<RemoteAccountEntity>,
    @InjectRepository(RemoteWatchEntity) private readonly watches: Repository<RemoteWatchEntity>,
    @InjectDataSource() private readonly connection: DataSource,
    private readonly redisService: RedisService,
    private readonly lockService: LockService,
    private readonly configService: ConfigService,
    private readonly provider: RemoteProviderService,
    private readonly users: UserService,
    private readonly problems: ProblemService,
    private readonly submissions: SubmissionService,
    private readonly contests: ContestService,
    private readonly audit: AuditService,
    private readonly codeforcesCredentials: CodeforcesCredentialsService,
    private readonly codeforcesImportBuffer: CodeforcesImportBufferService,
    private readonly monitor: RemoteJudgeMonitorService,
    private readonly atcoderSessions: AtcoderSessionService,
    private readonly metrics: RemoteJudgeMetricsService
  ) {}

  private get settings() {
    const config = this.configService.config.remoteJudge;
    return {
      enabled: config?.enabled ?? true,
      intervalSeconds: config?.intervalSeconds ?? 30,
      activeMinutes: config?.activeMinutes ?? 10
    };
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      if (!this.settings.enabled) return;
      for (const platform of [SubmissionMethod.Codeforces, SubmissionMethod.AtCoder]) {
        if (this.running.has(platform)) continue;
        this.running.add(platform);
        this.tick(platform)
          .catch(error => logger.warn(`Remote sync worker: ${error.message}`))
          .finally(() => this.running.delete(platform));
      }
    }, 1000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async list(user: UserEntity) {
    const accounts = await this.accounts.findBy({ userId: user.id });
    return {
      enabled: this.settings.enabled,
      accounts: accounts.map(account => ({
        platform: account.platform,
        handle: account.handle,
        verifiedAt: account.verifiedAt,
        lastSyncedAt: account.lastSyncedAt,
        nextSyncAt:
          account.codeforcesLiveAt && account.codeforcesLiveAt < account.nextSyncAt
            ? account.codeforcesLiveAt
            : account.nextSyncAt,
        activeUntil: account.activeUntil,
        lastError: account.codeforcesLiveState?.lastError || account.lastError,
        atcoderSessionConfigured: !!account.atcoderSessionConfigured,
        codeforcesSourceEnabled: !!account.codeforcesSourceEnabled,
        codeforcesSourceError: account.codeforcesSourceError,
        codeforcesSourceRetryAt: account.codeforcesSourceRetryAt,
        importingHistory:
          this.settings.enabled &&
          !account.lastError &&
          account.platform === SubmissionMethod.Codeforces &&
          (!!account.scan || (account.cursor === "0" && account.catchUpRequested))
      }))
    };
  }

  async beginBinding(user: UserEntity, request: BindRemoteAccountDto) {
    if (request.platform === SubmissionMethod.AtCoder) throw new BadRequestException("ATCODER_SESSION_REQUIRED");
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(request.handle)) throw new BadRequestException("INVALID_HANDLE");
    const redis = this.redisService.getSharedClient();
    if (!(await redis.set(`remote-bind-rate:${user.id}`, "1", "EX", 30, "NX")))
      throw new BadRequestException("BIND_COOLDOWN");
    // Keep the proof short enough for remote profile fields: NSOJ- plus six uppercase letters.
    const code = `NSOJ-${Array.from({ length: 6 }, () => String.fromCharCode(65 + randomInt(26))).join("")}`;
    await redis.set(
      `remote-bind:${user.id}:${request.platform}`,
      JSON.stringify({ handle: request.handle, code }),
      "EX",
      900
    );
    return { code, expiresIn: 900 };
  }

  async verifyBinding(user: UserEntity, platform: SubmissionMethod) {
    if (platform === SubmissionMethod.AtCoder) throw new BadRequestException("ATCODER_SESSION_REQUIRED");
    return await this.lockService.lock(`RemoteAccountUser_${user.id}_${platform}`, async () => {
      const redis = this.redisService.getSharedClient();
      const key = `remote-bind:${user.id}:${platform}`;
      const pending = JSON.parse(await redis.get(key));
      if (!pending) throw new BadRequestException("VERIFICATION_EXPIRED");
      if (!(await redis.set(`remote-verify-rate:${user.id}`, "1", "EX", 10, "NX")))
        throw new BadRequestException("BIND_COOLDOWN");
      if (!(await this.provider.verifyProfile(platform, pending.handle, pending.code)))
        throw new BadRequestException("VERIFICATION_MISMATCH");
      const handleKey = pending.handle.toLowerCase();
      return await this.lockService.lock(`RemoteAccountHandle_${platform}_${handleKey}`, async () => {
        if (await this.accounts.findOneBy({ platform, handleKey }))
          throw new BadRequestException("ACCOUNT_ALREADY_BOUND");
        if (await this.accounts.findOneBy({ userId: user.id, platform })) throw new BadRequestException("UNBIND_FIRST");
        await this.accounts.save(
          this.accounts.create({
            userId: user.id,
            platform,
            handle: pending.handle,
            handleKey,
            verifiedAt: new Date(),
            cursor: "0",
            nextSyncAt: new Date(),
            activeUntil: new Date(0),
            catchUpRequested: true,
            scan: null,
            failures: 0,
            lastError: null
          })
        );
        await redis.del(key);
        return await this.list(user);
      });
    });
  }

  async unbind(user: UserEntity, platform: SubmissionMethod) {
    return await this.lockService.lock(`RemoteAccountUser_${user.id}_${platform}`, async () => {
      const account = await this.accounts.findOneBy({ userId: user.id, platform });
      if (account)
        await this.lockService.lock(`RemoteAccount_${account.id}`, async () => {
          await this.accounts.delete({ id: account.id });
        });
      await this.redisService.getSharedClient().del(`remote-bind:${user.id}:${platform}`);
      return await this.list(user);
    });
  }

  async setAtcoderSession(user: UserEntity, request: SetAtcoderSessionDto) {
    const session = normalizeAtcoderSession(request.atcoderSession);
    if (
      (request.clear !== undefined && typeof request.clear !== "boolean") ||
      (request.clear && request.atcoderSession !== undefined) ||
      (!request.clear && !session)
    )
      throw new BadRequestException("INVALID_ATCODER_SESSION");
    const platform = SubmissionMethod.AtCoder;
    return await this.lockService.lock(`RemoteAccountUser_${user.id}_${platform}`, async () => {
      const account = await this.accounts.findOneBy({ userId: user.id, platform });
      if (request.clear) {
        if (account)
          await this.lockService.lock(`RemoteAccount_${account.id}`, async () => {
            await this.accounts.update(
              { id: account.id },
              {
                atcoderSession: null,
                atcoderSessionConfigured: false,
                resultAcquisition: null,
                lastError: "REMOTE_AUTH_REQUIRED",
                lastErrorAt: new Date(),
                failures: 0,
                nextSyncAt: new Date(),
                catchUpRequested: false
              }
            );
          });
        return await this.list(user);
      }
      const redis = this.redisService.getSharedClient();
      if (!(await redis.set(`remote-atcoder-session-check:${user.id}`, "1", "EX", 10, "NX")))
        throw new BadRequestException("BIND_COOLDOWN");
      const handle = await this.provider.identifyAtcoderSession(session, account?.id);
      const handleKey = handle.toLowerCase();
      // A refresh must never silently move existing watches or submission history to another account.
      if (account && account.handleKey !== handleKey) throw new Error("REMOTE_SESSION_IDENTITY_MISMATCH");
      await this.lockService.lock(`RemoteAccountHandle_${platform}_${handleKey}`, async () => {
        const owner = await this.accounts.findOneBy({ platform, handleKey });
        if (owner && owner.userId !== user.id) throw new BadRequestException("ACCOUNT_ALREADY_BOUND");
        const save = async () => {
          try {
            // Allocate the account ID and encrypt with its identity in one transaction. Failed
            // encryption or storage cannot leave a half-created binding behind.
            await this.connection.transaction(async manager => {
              const repository = manager.getRepository(RemoteAccountEntity);
              const target =
                account ||
                (await repository.save(
                  repository.create({
                    userId: user.id,
                    platform,
                    handle,
                    handleKey,
                    verifiedAt: new Date(),
                    cursor: "0",
                    nextSyncAt: new Date(),
                    activeUntil: new Date(0),
                    catchUpRequested: true,
                    scan: null,
                    failures: 0,
                    lastError: null
                  })
                ));
              await repository.update(
                { id: target.id },
                {
                  atcoderSession: this.atcoderSessions.encrypt(target, session),
                  atcoderSessionConfigured: true,
                  lastError: null,
                  lastErrorAt: null,
                  failures: 0,
                  nextSyncAt: new Date(),
                  catchUpRequested: true,
                  catchUpVersion: () => "catchUpVersion + 1"
                }
              );
            });
          } catch (error) {
            if (error?.driverError?.code === "ER_DUP_ENTRY" || error?.code === "ER_DUP_ENTRY")
              throw new BadRequestException("ACCOUNT_ALREADY_BOUND");
            throw error;
          }
        };
        if (account) await this.lockService.lock(`RemoteAccount_${account.id}`, save);
        else await save();
      });
      return await this.list(user);
    });
  }

  async setCodeforcesCredentials(user: UserEntity, request: SetCodeforcesCredentialsDto) {
    const credentials = {
      apiKey: typeof request.apiKey === "string" ? request.apiKey.trim() : undefined,
      apiSecret: typeof request.apiSecret === "string" ? request.apiSecret.trim() : undefined
    };
    if (
      (request.clear !== undefined && typeof request.clear !== "boolean") ||
      (request.clear && (request.apiKey !== undefined || request.apiSecret !== undefined)) ||
      (!request.clear && !validCodeforcesCredentials(credentials))
    )
      throw new BadRequestException("INVALID_CF_CREDENTIALS");
    return await this.lockService.lock(`RemoteAccountUser_${user.id}_${SubmissionMethod.Codeforces}`, async () => {
      const account = await this.accounts.findOneBy({ userId: user.id, platform: SubmissionMethod.Codeforces });
      if (!account) throw new BadRequestException("CF_ACCOUNT_REQUIRED");
      await this.lockService.lock(`RemoteAccount_${account.id}`, async () => {
        await this.accounts.update(
          { id: account.id },
          {
            codeforcesCredentials: request.clear ? null : this.codeforcesCredentials.encrypt(account, credentials),
            codeforcesSourceEnabled: !request.clear,
            codeforcesSourceError: null,
            codeforcesSourceRetryAt: null,
            ...(!request.clear
              ? {
                  cursor: "0",
                  scan: null,
                  codeforcesSummaryVersion: 1,
                  catchUpRequested: true,
                  catchUpVersion: () => "catchUpVersion + 1",
                  nextSyncAt: new Date(),
                  failures: 0,
                  lastError: null
                }
              : {})
          }
        );
      });
      return await this.list(user);
    });
  }

  private async context(user: UserEntity, request: RemoteContextDto) {
    if (!request.problemId) throw new BadRequestException("PROBLEM_REQUIRED");
    const problem = await this.problems.findProblemById(request.problemId);
    if (!problem) throw new BadRequestException("NO_SUCH_PROBLEM");
    let contest;
    if (request.contestId) {
      contest = await this.contests.findContestById(request.contestId);
      if (
        !contest ||
        !request.contestProblemIndex ||
        contest.problemIds[request.contestProblemIndex - 1] !== problem.id
      )
        throw new BadRequestException("NO_SUCH_CONTEST_PROBLEM");
      if (
        !(await this.contests.userHasPermission(user, contest, ContestPermissionType.View)) ||
        !this.contests.isUnveiled(contest, user)
      )
        throw new ForbiddenException();
    } else if (!(await this.problems.userHasPermission(user, problem, ProblemPermissionType.View)))
      throw new ForbiddenException();
    if (!problem.remoteProblem || problem.submissionMethod === SubmissionMethod.Local)
      throw new BadRequestException("NOT_REMOTE_PROBLEM");
    return { problem, contest };
  }

  private async scheduleCodeforcesSubmission(accountId: number, intent: boolean): Promise<void> {
    await this.lockService.lock(`RemoteAccount_${accountId}`, async () => {
      const account = await this.accounts.findOneBy({ id: accountId });
      if (!account || account.platform !== SubmissionMethod.Codeforces) return;
      const cooldownMs = await this.provider.getCodeforcesCooldownMs();
      const now = Date.now();
      const soon = now + CODEFORCES_SUBMIT_INITIAL_DELAY_MS;
      const state = account.codeforcesSyncState;
      const tracking = intent
        ? { ...state, idlePolls: 0, submissionUntil: now + CODEFORCES_SUBMIT_TRACKING_MS }
        : state;
      if (account.scan || account.cursor === "0" || account.codeforcesLiveState) {
        if (!intent && account.codeforcesLiveAt) return;
        const live = account.codeforcesLiveState || {
          cursor: account.cursor,
          since: Math.floor((now - this.settings.activeMinutes * 60000) / 1000)
        };
        const backoff = live.failures ? +account.codeforcesLiveAt : account.failures > 0 ? +account.nextSyncAt : 0;
        await this.accounts.update(
          { id: account.id },
          {
            codeforcesSyncState: tracking,
            codeforcesLiveState: live,
            codeforcesLiveAt: new Date(
              Math.max(Math.min(soon, +account.codeforcesLiveAt || soon), backoff, now + cooldownMs)
            )
          }
        );
        return;
      }
      if (!intent) return;
      const due = +account.nextSyncAt;
      // Only idle polling may be brought forward. Preserve account errors and shared pauses.
      const next = account.lastError || account.failures > 0 ? Math.max(soon, due) : Math.min(soon, due);
      await this.accounts.update(
        { id: account.id },
        {
          codeforcesSyncState: tracking,
          nextSyncAt: new Date(Math.max(next, now + cooldownMs))
        }
      );
    });
  }

  async activate(user: UserEntity, request: RemoteActivateDto) {
    let platform: SubmissionMethod;
    let submissionIntent = false;
    if (request.problemId) {
      const { problem, contest } = await this.context(user, request);
      platform = problem.submissionMethod;
      const account = await this.accounts.findOneBy({ userId: user.id, platform });
      if (account) {
        const [, submittable] = await this.problems.getProblemJudgeInfo(problem);
        if (
          submittable &&
          (!contest?.groupIds ||
            (await this.contests.canSubmitInContest(user, contest, this.contests.getSubmissionPhase(contest))))
        ) {
          submissionIntent = platform === SubmissionMethod.Codeforces && request.submissionIntent === true;
          const firstVisit = await this.lockService.lock(`RemoteWatch_${account.id}_${problem.id}`, async () => {
            const now = new Date();
            const last = await this.watches.findOne({
              where: { accountId: account.id, problemId: problem.id },
              order: { startedAt: "DESC", id: "DESC" }
            });
            const until =
              contest && this.contests.isRunning(contest, now)
                ? contest.endTime
                : new Date(Date.now() + this.settings.activeMinutes * 60000);
            if (last && last.contestId === (contest?.id || 0) && last.until > now) {
              await this.watches.update({ id: last.id }, { until });
            } else {
              // Close the preceding interval but retain it for delayed upstream results.
              if (last && last.until > now) await this.watches.update({ id: last.id }, { until: now });
              await this.watches.save(
                this.watches.create({
                  accountId: account.id,
                  problemId: problem.id,
                  contestId: contest?.id || 0,
                  contestProblemIndex: request.contestProblemIndex || 0,
                  startedAt: now,
                  until
                })
              );
            }
            return !last;
          });
          // Register context before waiting for a long history worker: the user can submit immediately.
          if (platform === SubmissionMethod.Codeforces && firstVisit && account.cursor !== "0")
            await this.lockService.lock(`RemoteAccount_${account.id}`, async () => {
              const current = await this.accounts.findOneBy({ id: account.id });
              if (current)
                await this.accounts.update(
                  { id: account.id },
                  { codeforcesSyncState: { ...current.codeforcesSyncState, historyRequested: true } }
                );
            });
        }
      }
    } else if (request.contestId || request.contestProblemIndex || request.submissionIntent)
      throw new BadRequestException("PROBLEM_REQUIRED");
    const accounts = await this.accounts.findBy({ userId: user.id, ...(platform ? { platform } : {}) });
    for (const account of accounts) {
      // A refresh cannot bypass the upstream sync cooldown or reset history pagination.
      await this.accounts.update(
        { id: account.id },
        {
          catchUpRequested: true,
          catchUpVersion: () => "catchUpVersion + 1",
          ...(request.problemId ? { activeUntil: new Date(Date.now() + this.settings.activeMinutes * 60000) } : {})
        }
      );
      if (
        submissionIntent ||
        (request.problemId &&
          account.platform === SubmissionMethod.Codeforces &&
          (account.scan || account.cursor === "0") &&
          !account.codeforcesLiveAt)
      )
        await this.scheduleCodeforcesSubmission(account.id, submissionIntent);
    }
    return await this.list(user);
  }

  async status(user: UserEntity, request: RemoteContextDto) {
    const { problem, contest } = await this.context(user, request);
    const account = await this.accounts.findOneBy({ userId: user.id, platform: problem.submissionMethod });
    const latest = await this.connection
      .getRepository(SubmissionEntity)
      .createQueryBuilder("submission")
      .where("submission.submitterId = :userId AND submission.problemId = :problemId", {
        userId: user.id,
        problemId: problem.id
      })
      .andWhere(request.contestId ? "submission.contestId = :contestId" : "submission.contestId IS NULL", {
        contestId: request.contestId
      })
      .andWhere("submission.remoteKey IS NOT NULL")
      .orderBy("submission.submitTime", "DESC")
      .addOrderBy("submission.id", "DESC")
      .getOne();
    const hideResult = contest && (await this.contests.shouldHideNoiResult(user, contest));
    const revision = latest?.remote?.resultSavedAt;
    return {
      enabled: this.settings.enabled,
      bound: !!account,
      handle: account?.handle,
      lastSyncedAt: account?.lastSyncedAt,
      lastError: account?.codeforcesLiveState?.lastError || account?.lastError,
      latest: latest
        ? {
            id: latest.id,
            status: hideResult ? "Submitted" : latest.status,
            submittedAt: latest.submitTime,
            remote: hideResult ? undefined : this.submissions.getRemoteMeta(latest),
            revision: !hideResult && !latest.remote?.historical && recentResultRevision(revision) ? revision : undefined
          }
        : null
    };
  }

  async recordVisibleResult(user: UserEntity, request: RemoteVisibleResultDto) {
    if (!user || !recentResultRevision(request.revision)) return {};
    const { problem, contest } = await this.context(user, request);
    const submission = await this.submissions.findSubmissionById(request.submissionId);
    if (
      !submission?.remote ||
      submission.submitterId !== user.id ||
      submission.problemId !== problem.id ||
      (submission.contestId ?? null) !== (contest?.id ?? null) ||
      submission.remote.resultSavedAt !== request.revision ||
      submission.remote.historical ||
      submission.status === SubmissionStatus.Pending ||
      (contest && (await this.contests.shouldHideNoiResult(user, contest)))
    )
      return {};
    await this.metrics.recordForeground(submission.remote.platform, submission.id, request.revision);
    return {};
  }

  async setMethod(user: UserEntity, request: SetSubmissionMethodDto) {
    const problem = await this.problems.findProblemById(request.problemId);
    if (!problem) throw new BadRequestException("NO_SUCH_PROBLEM");
    if (!(await this.problems.userHasPermission(user, problem, ProblemPermissionType.Modify)))
      throw new ForbiddenException();
    let source;
    try {
      source = parseRemoteProblem(request.submissionMethod, request.remoteUrl);
    } catch {
      throw new BadRequestException("INVALID_REMOTE_URL");
    }
    if (source && request.remoteFullScore) source.fullScore = request.remoteFullScore;
    let { submittable } = request;
    await this.problems.lockProblemById(problem.id, "Write", async locked => {
      if (!locked) throw new BadRequestException("NO_SUCH_PROBLEM");
      if (source && locked.type === ProblemType.SubmitAnswer)
        throw new BadRequestException("REMOTE_SUBMIT_ANSWER_UNSUPPORTED");
      if (source && (await this.connection.getRepository(ProblemFileEntity).countBy({ problemId: problem.id })))
        throw new BadRequestException("REMOVE_FILES_FIRST");
      if (
        await this.connection
          .getRepository(SubmissionEntity)
          .countBy({ problemId: problem.id, status: SubmissionStatus.Pending })
      )
        throw new BadRequestException("PENDING_SUBMISSIONS");
      const changed =
        locked.submissionMethod !== request.submissionMethod ||
        locked.remoteProblem?.contestId !== source?.contestId ||
        locked.remoteProblem?.taskId !== source?.taskId;
      // Remote judging does not depend on the previous local test data or submission setting.
      if (
        submittable == null &&
        source &&
        (!locked.submissionMethod || locked.submissionMethod === SubmissionMethod.Local)
      )
        submittable = true;
      await this.connection.transaction(async manager => {
        if (changed) await manager.delete(RemoteWatchEntity, { problemId: problem.id });
        await manager.update(
          ProblemEntity,
          { id: problem.id },
          {
            submissionMethod: request.submissionMethod,
            remoteProblem: source,
            remoteProblemKey: source ? `${source.contestId}:${source.taskId}` : null
          }
        );
        if (submittable != null)
          await manager.update(ProblemJudgeInfoEntity, { problemId: problem.id }, { submittable });
      });
      await this.problems.clearProblemPreprocessedJudgeInfoCache(problem.id);
    });
    await this.audit.log("problem.set_submission_method", AuditLogObjectType.Problem, problem.id, {
      oldMethod: problem.submissionMethod,
      oldSource: problem.remoteProblem,
      newMethod: request.submissionMethod,
      newSource: source,
      submittable
    });
    return {};
  }

  private async importResult(
    account: RemoteAccountEntity,
    user: UserEntity,
    row: RemoteSubmission,
    problems: ProblemEntity[],
    watches: RemoteWatchEntity[],
    rememberObservation = false
  ) {
    if (!Number.isSafeInteger(row.submittedAt) || row.submittedAt <= 0 || row.submittedAt > Date.now() / 1000 + 60)
      return;
    for (const candidate of problems) {
      if (candidate.remoteProblem?.contestId !== row.contestId || candidate.remoteProblem?.taskId !== row.taskId)
        continue;
      await this.problems.lockProblemById(candidate.id, "Read", async problem => {
        if (
          !problem ||
          problem.submissionMethod !== account.platform ||
          problem.remoteProblem?.contestId !== row.contestId ||
          problem.remoteProblem?.taskId !== row.taskId
        )
          return;
        const [, submittable] = await this.problems.getProblemJudgeInfo(problem);
        if (!submittable) return;
        const normalizedStatus =
          row.status === SubmissionStatus.WrongAnswer && row.points > 0 && problem.remoteProblem.fullScore
            ? SubmissionStatus.PartiallyCorrect
            : row.status;
        const { firstObservedAt, ...remoteRow } = row;
        const remote = {
          ...remoteRow,
          status: normalizedStatus,
          platform: account.platform,
          handle: account.handle,
          historical: row.submittedAt * 1000 < +account.verifiedAt
        };
        const restricted = await this.contests.getContestAccessRestriction(user);
        // One original submission creates one NSOJ record per problem, even when watched in a contest.
        // The most recently selected valid contest owns the submission, as with a local submit form.
        let contestContext;
        const matchingWatches = watches
          .filter(
            item =>
              item.contestId > 0 &&
              item.problemId === problem.id &&
              +item.startedAt <= row.submittedAt * 1000 &&
              row.submittedAt * 1000 < +item.until
          )
          .sort((a, b) => +b.startedAt - +a.startedAt || b.id - a.id);
        for (const watch of matchingWatches) {
          const contest = await this.contests.findContestById(watch.contestId);
          if (!contest || contest.problemIds[watch.contestProblemIndex - 1] !== problem.id) continue;
          const submittedAt = new Date(row.submittedAt * 1000);
          const phase = this.contests.getSubmissionPhase(contest, submittedAt);
          if (!phase) continue;
          if (contest.groupIds) {
            if (!(await this.contests.canSubmitInContest(user, contest, phase, submittedAt))) continue;
          } else if (
            (restricted.length && !restricted.some(item => item.id === contest.id)) ||
            !(await this.contests.userHasPermission(user, contest, ContestPermissionType.View))
          )
            continue;
          contestContext = { id: contest.id, problemIndex: watch.contestProblemIndex, phase };
          break;
        }
        if (
          contestContext ||
          (restricted.length === 0 &&
            (await this.problems.userHasPermission(user, problem, ProblemPermissionType.View)))
        ) {
          const saved = await this.submissions.importRemoteSubmission(
            user,
            problem,
            remote,
            contestContext,
            rememberObservation
          );
          if (saved && !remote.historical)
            this.metrics?.observe(account.platform, "observation_to_save", firstObservedAt ?? row.observedAt, saved);
        }
      });
    }
  }

  private async bufferedCodeforcesPage(
    account: RemoteAccountEntity,
    scan: RemoteAccountEntity["scan"],
    source: Pick<RemotePage, "sourceError" | "sourceRetryAt" | "sourceErrorDetails">
  ): Promise<RemotePage> {
    const page = await this.codeforcesImportBuffer.read(account.id, scan.bufferKey);
    return {
      ...page,
      sourceError: source.sourceError,
      sourceErrorDetails: source.sourceErrorDetails,
      sourceRetryAt: source.sourceRetryAt,
      cursor: page.more ? account.cursor : scan.importCursor,
      scan: page.more ? scan : null,
      pending: !!scan.importPending
    };
  }

  private async remoteProblems(platform: SubmissionMethod, submissions: RemoteSubmission[]): Promise<ProblemEntity[]> {
    const sourceKeys = [...new Set(submissions.map(row => `${row.contestId}:${row.taskId}`))];
    return sourceKeys.length
      ? await this.connection.getRepository(ProblemEntity).findBy({
          submissionMethod: platform,
          remoteProblemKey: In(sourceKeys)
        })
      : [];
  }

  private async codeforcesImportPage(account: RemoteAccountEntity): Promise<RemotePage> {
    if (account.scan?.bufferKey && account.scan.importCursor !== undefined)
      return await this.bufferedCodeforcesPage(account, account.scan, {
        sourceError: account.codeforcesSourceError,
        sourceRetryAt: account.codeforcesSourceRetryAt
      });
    // Restart legacy in-flight scans so every page participates in the ordered batch.
    const scan = account.scan?.bufferKey ? account.scan : null;
    this.monitor?.setTaskPhase(SubmissionMethod.Codeforces, scan || account.cursor === "0" ? "Collecting" : "Syncing");
    const page = await this.provider.getPage({ ...account, scan });
    await this.requestCodeforcesSourceRepair(account, page);
    if (!scan && !page.more) {
      await this.codeforcesImportBuffer.discard(account.id);
      page.submissions.sort((a, b) => a.submittedAt - b.submittedAt || Number(a.id) - Number(b.id));
      return page;
    }
    const bufferKey = scan?.bufferKey || randomBytes(12).toString("hex");
    // Keep only submissions for linked NSOJ problems, rather than staging an account's entire source archive.
    const linked = new Set(
      (await this.remoteProblems(SubmissionMethod.Codeforces, page.submissions)).map(
        problem => problem.remoteProblemKey
      )
    );
    await this.codeforcesImportBuffer.stage(
      account.id,
      bufferKey,
      page.submissions.filter(row => linked.has(`${row.contestId}:${row.taskId}`))
    );
    if (page.more) return { ...page, submissions: [], scan: { ...page.scan, bufferKey } };
    const importScan: RemoteAccountEntity["scan"] = {
      ...scan,
      bufferKey,
      importCursor: page.cursor,
      importPending: page.pending
    };
    this.monitor?.setTaskPhase(SubmissionMethod.Codeforces, "Importing");
    // Persist the collection/import boundary before allocating any submission IDs.
    await page.acknowledge?.();
    await this.accounts.update(
      { id: account.id },
      {
        scan: importScan,
        codeforcesSourceError: page.sourceError || null,
        codeforcesSourceRetryAt: page.sourceRetryAt || null
      }
    );
    return {
      ...(await this.bufferedCodeforcesPage(account, importScan, page)),
      acquisition: page.acquisition,
      observedAt: page.observedAt
    };
  }

  private async requestCodeforcesSourceRepair(account: RemoteAccountEntity, page: RemotePage): Promise<void> {
    if (!account.codeforcesSourceError || page.sourceError) return;
    account.codeforcesSyncState = {
      ...account.codeforcesSyncState,
      historyRequested: true,
      nextHistoryAt: Math.max(
        account.codeforcesSyncState?.nextHistoryAt || 0,
        Date.now() + CODEFORCES_HISTORY_RESCAN_MS
      )
    };
    await this.accounts.update({ id: account.id }, { codeforcesSyncState: account.codeforcesSyncState });
  }

  private async tick(platform: SubmissionMethod): Promise<void> {
    const codeforces = platform === SubmissionMethod.Codeforces;
    const paused = codeforces && (await this.provider.getCodeforcesCooldownMs()) > 0;
    const now = new Date();
    const active = "(account.activeUntil > :now OR account.catchUpRequested = 1)";
    const historyDue = `(account.nextSyncAt <= :now AND ${active})`;
    const liveDue = "account.codeforcesLiveAt <= :now";
    const buffered = "JSON_EXTRACT(account.scan, '$.importCursor') IS NOT NULL";
    const eligible = paused
      ? `${historyDue} AND ${buffered}`
      : codeforces
      ? `(${liveDue} OR ${historyDue})`
      : `account.nextSyncAt <= :now AND account.atcoderSessionConfigured = 1 AND (${active} OR ${ATCODER_PENDING_WORK})`;
    const candidate = await this.accounts
      .createQueryBuilder("account")
      .where(`account.platform = :platform AND ${eligible}`, { platform, now })
      .orderBy(
        codeforces && !paused
          ? `CASE WHEN ${liveDue} THEN DATE_SUB(account.codeforcesLiveAt, INTERVAL 30 SECOND) ELSE account.nextSyncAt END`
          : "account.nextSyncAt",
        "ASC"
      )
      .limit(1)
      .getOne();
    if (!candidate) return;
    const redis = this.redisService.getSharedClient();
    const token = randomBytes(12).toString("hex");
    const claim = `remote-sync-claim:${candidate.id}`;
    if (!(await redis.set(claim, token, "PX", 120000, "NX"))) return;
    try {
      await this.lockService.lock(`RemoteAccount_${candidate.id}`, async () => {
        const account = await this.accounts.findOneBy({ id: candidate.id });
        if (!account || !this.settings.enabled) return;
        const live =
          codeforces && !paused && account.codeforcesLiveAt && +account.codeforcesLiveAt <= Date.now()
            ? account.codeforcesLiveState
            : null;
        const importingBuffer = codeforces && account.scan?.importCursor !== undefined;
        if (!live && (account.nextSyncAt > new Date() || (paused && !importingBuffer))) return;
        const startedAt = Date.now();
        if (
          live &&
          !live.scan &&
          !live.pending &&
          !(+account.activeUntil > startedAt) &&
          !(account.codeforcesSyncState?.submissionUntil > startedAt)
        ) {
          await this.accounts.update({ id: account.id }, { codeforcesLiveAt: null, codeforcesLiveState: null });
          return;
        }
        this.metrics?.observe(
          platform,
          "queue_wait",
          +(live ? account.codeforcesLiveAt : account.nextSyncAt),
          startedAt
        );
        this.monitor?.startTask(
          platform,
          account.id,
          !live && importingBuffer
            ? "Importing"
            : !live && codeforces && (account.scan || account.cursor === "0")
            ? "Collecting"
            : "Syncing"
        );
        let user: UserEntity;
        try {
          user = await this.users.findUserById(account.userId);
          if (!user?.isActive) {
            await this.accounts.update(
              { id: account.id },
              {
                activeUntil: new Date(0),
                catchUpRequested: false,
                codeforcesLiveAt: null,
                codeforcesLiveState: null
              }
            );
            return;
          }
          if (codeforces && !live && !importingBuffer && account.codeforcesSummaryVersion === 0) {
            // Existing accounts backfill summaries once on their next active sync.
            await this.accounts.update({ id: account.id }, { codeforcesSummaryVersion: 1, cursor: "0", scan: null });
            Object.assign(account, { codeforcesSummaryVersion: 1, cursor: "0", scan: null });
          }
          if (codeforces && !live && !account.scan) {
            const state = account.codeforcesSyncState || {};
            if (
              account.cursor === "0" ||
              (state.historyRequested && !(state.nextHistoryAt > Date.now()) && !state.submissionUntil)
            ) {
              // Coalesce new-problem backfills without repeatedly discarding an in-flight scan.
              const codeforcesSyncState = {
                ...state,
                historyRequested: false,
                nextHistoryAt: Date.now() + CODEFORCES_HISTORY_RESCAN_MS
              };
              await this.accounts.update({ id: account.id }, { cursor: "0", codeforcesSyncState });
              Object.assign(account, { cursor: "0", codeforcesSyncState });
            }
          }
          let watches: RemoteWatchEntity[];
          let atcoderSession: AtcoderSessionContext;
          let liveTargets: AtcoderLiveTarget[];
          if (platform === SubmissionMethod.AtCoder) {
            // Keep the account due while paused so a newly saved session takes effect on the next turn.
            atcoderSession = await this.provider.getAtcoderSessionContext(account.id);
            if (!atcoderSession.session) return;
            const { cooldownMs } = atcoderSession;
            if (cooldownMs > 0) {
              // Release this user's position in the due queue so their pause cannot starve others.
              await this.accounts.update({ id: account.id }, { nextSyncAt: new Date(Date.now() + cooldownMs) });
              return;
            }
            watches = await this.watches.findBy({ accountId: account.id });
            const recent = watches.filter(watch => +watch.until >= Date.now() - 86400000);
            const ids = [...new Set(recent.map(watch => watch.problemId))];
            const watchedProblems = ids.length
              ? await this.connection.getRepository(ProblemEntity).findBy({ id: In(ids), submissionMethod: platform })
              : [];
            liveTargets = [
              ...new Set(
                watchedProblems.flatMap(problem => (problem.remoteProblem ? [problem.remoteProblem.contestId] : []))
              )
            ].map(contestId => ({ contestId }));
          }
          const page = live
            ? await this.provider.getCodeforcesLivePage(account, live)
            : codeforces
            ? await this.codeforcesImportPage(account)
            : await this.provider.getPage(account, liveTargets, atcoderSession, phase =>
                this.monitor?.setTaskPhase(platform, phase)
              );
          if (page.observedAt) this.metrics?.observe(platform, "upstream_observation", startedAt, page.observedAt);
          if (live) {
            await this.requestCodeforcesSourceRepair(account, page);
            page.submissions.sort((a, b) => a.submittedAt - b.submittedAt || Number(a.id) - Number(b.id));
          }
          const problems = await this.remoteProblems(platform, page.submissions);
          watches ??= await this.watches.findBy({ accountId: account.id });
          if (page.submissions.length) this.monitor?.setTaskPhase(platform, "Importing");
          for (const row of page.submissions) await this.importResult(account, user, row, problems, watches, !!live);
          if (!codeforces && page.pending && !account.catchUpRequested)
            await this.accounts.update({ id: account.id }, { catchUpRequested: true });
          await page.acknowledge?.();
          if (page.warning)
            await this.monitor?.recordError(account, user, {
              error: page.warning.error,
              details: page.warning.details,
              at: new Date()
            });
          const newSourceError =
            page.sourceError &&
            (page.sourceError !== account.codeforcesSourceError ||
              +page.sourceRetryAt !== +account.codeforcesSourceRetryAt);
          const sourceStatus = {
            codeforcesSourceError: page.sourceError || null,
            codeforcesSourceRetryAt: page.sourceRetryAt || null
          };
          if (live) {
            const completedAt = Date.now();
            const tracking =
              account.codeforcesSyncState?.submissionUntil > completedAt ||
              (!!account.codeforcesSyncState?.submissionUntil && page.pending);
            const keep =
              page.more ||
              page.pending ||
              tracking ||
              (+account.activeUntil > completedAt && (account.scan || account.cursor === "0"));
            await this.accounts.update(
              { id: account.id },
              {
                codeforcesLiveAt: keep
                  ? new Date(
                      completedAt +
                        (tracking || page.pending || page.more
                          ? CODEFORCES_SUBMIT_POLL_INTERVAL_MS
                          : this.settings.intervalSeconds * 1000)
                    )
                  : null,
                codeforcesLiveState: keep
                  ? { since: live.since, cursor: page.cursor, scan: page.scan, pending: page.pending }
                  : null,
                ...(page.acquisition ? { resultAcquisition: page.acquisition } : {}),
                lastSyncedAt: new Date(completedAt),
                ...sourceStatus
              }
            );
          } else {
            let syncDelayMs = page.more ? 1000 : page.pollAfterMs ?? this.settings.intervalSeconds * 1000;
            let { codeforcesSyncState } = account;
            if (platform === SubmissionMethod.Codeforces) {
              const tracking =
                !account.codeforcesLiveAt &&
                (codeforcesSyncState?.submissionUntil > Date.now() ||
                  (!!codeforcesSyncState?.submissionUntil && page.pending));
              const changed = page.more || page.pending || page.cursor !== account.cursor;
              const idlePolls = changed || tracking ? 0 : Math.min(4, (codeforcesSyncState?.idlePolls || 0) + 1);
              codeforcesSyncState = {
                ...codeforcesSyncState,
                idlePolls,
                submissionUntil: tracking || account.codeforcesLiveAt ? codeforcesSyncState?.submissionUntil : undefined
              };
              syncDelayMs = page.more
                ? page.scan?.importCursor !== undefined
                  ? 1000
                  : CODEFORCES_HISTORY_INTERVAL_MS
                : tracking
                ? CODEFORCES_SUBMIT_POLL_INTERVAL_MS
                : Math.max(syncDelayMs, Math.min(300000, 30000 * 2 ** idlePolls));
            }
            await this.accounts.update(
              { id: account.id },
              {
                cursor: page.cursor,
                scan: page.scan,
                ...(page.acquisition || platform === SubmissionMethod.AtCoder
                  ? { resultAcquisition: page.acquisition ?? null }
                  : {}),
                lastSyncedAt: new Date(),
                lastError: null,
                lastErrorAt: null,
                failures: 0,
                ...(platform === SubmissionMethod.Codeforces
                  ? {
                      ...sourceStatus,
                      codeforcesSyncState
                    }
                  : {}),
                nextSyncAt: new Date(Date.now() + syncDelayMs),
                // A return-to-site request arriving during this sync must survive its completion.
                catchUpRequested:
                  page.more ||
                  page.pending ||
                  (platform === SubmissionMethod.Codeforces && codeforcesSyncState?.submissionUntil > Date.now())
                    ? true
                    : () => `IF(catchUpVersion = ${Number(account.catchUpVersion) || 0}, 0, 1)`
              }
            );
          }
          if (newSourceError)
            await this.monitor?.recordError(account, user, {
              error: page.sourceError,
              at: new Date(),
              retryAt: page.sourceRetryAt,
              details: page.sourceErrorDetails,
              kind: "Source"
            });
        } catch (error) {
          const cooldownMs =
            codeforces && (live || !importingBuffer) ? await this.provider.getCodeforcesCooldownMs() : 0;
          if (error.message === "REMOTE_COOLDOWN") {
            if (cooldownMs > 0)
              await this.accounts.update(
                { id: account.id },
                {
                  [live ? "codeforcesLiveAt" : "nextSyncAt"]: new Date(Date.now() + cooldownMs)
                }
              );
            return;
          }
          const failures = (live ? live.failures || 0 : account.failures) + 1;
          const at = new Date();
          const retryAt = new Date(
            Date.now() +
              Math.max(cooldownMs, Math.min(3600000, this.settings.intervalSeconds * 1000 * 2 ** Math.min(failures, 7)))
          );
          const code = /^REMOTE_[A-Z_]+$/.test(error.message) ? error.message : "REMOTE_SYNC_FAILED";
          await this.accounts.update(
            { id: account.id },
            live
              ? { codeforcesLiveAt: retryAt, codeforcesLiveState: { ...live, failures, lastError: code } }
              : {
                  failures,
                  lastError: code,
                  lastErrorAt: at,
                  nextSyncAt: retryAt
                }
          );
          await this.monitor?.recordError(account, user, { error: code, at, retryAt, details: error.details });
          logger.warn(
            `Remote sync ${platform} account ${account.id}: ${code} ${JSON.stringify(
              safeRemoteErrorDetails(error.details)
            )}`
          );
        } finally {
          this.monitor?.finishTask(platform);
        }
      });
    } finally {
      await redis.eval(
        "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
        1,
        claim,
        token
      );
    }
  }
}
