require("tsconfig-paths").register({ baseUrl: "./dist", paths: { "@/*": ["*"] } });

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { ContestController } = require("../dist/contest/contest.controller");
const { ContestAccessGuard } = require("../dist/contest/contest-access.guard");
const { ContestService, ContestPermissionType: Permission } = require("../dist/contest/contest.service");
const { ContestEntity } = require("../dist/contest/contest.entity");
const { UserEntity } = require("../dist/user/user.entity");
const { SubmissionService } = require("../dist/submission/submission.service");

function fixture() {
  const now = Date.now();
  const user = { id: 1 };
  const proctor = { id: 2 };
  const unrelatedAdmin = { id: 3 };
  const host = { id: 4 };
  const contest = {
    id: 10,
    holderId: host.id,
    adminIds: [],
    groupIds: [20, 30],
    isPublic: true,
    type: "noi",
    title: "Groups 20 and 30",
    problemIds: [101],
    startTime: new Date(now - 60000),
    endTime: new Date(now + 60000)
  };
  const registrations = new Map();
  const groups = new Map([
    [user.id, [30]],
    [proctor.id, [20]],
    [unrelatedAdmin.id, [30, 40]]
  ]);
  const adminGroups = new Map([
    [proctor.id, [20]],
    [unrelatedAdmin.id, [40]]
  ]);
  const key = ({ contestId, userId }) => `${contestId}/${userId}`;
  let conflicting = false;
  const participantRepository = {
    findOneBy: async where => registrations.get(key(where)) ?? null,
    findBy: async ({ userId }) => [...registrations.values()].filter(row => row.userId === userId && !row.withdrawnAt),
    insert: async entry => registrations.set(key(entry), entry),
    update: async (where, values) => Object.assign(registrations.get(key(where)), values),
    delete: async where => registrations.delete(key(where)),
    createQueryBuilder() {
      return {
        innerJoin() {
          return this;
        },
        where() {
          return this;
        },
        andWhere(sql) {
          assert.match(sql, /startTime < :endTime AND contest.endTime > :startTime/);
          return this;
        },
        getCount: async () => Number(conflicting)
      };
    }
  };
  const service = Object.assign(Object.create(ContestService.prototype), {
    contestRepository: {
      findOneBy: async () => contest,
      find: async () => [contest],
      manager: {
        async transaction(isolation, work) {
          assert.equal(isolation, "READ COMMITTED");
          return work({
            findOne: async (entity, { lock }) => {
              assert.equal(lock.mode, "pessimistic_write");
              return entity === ContestEntity ? contest : entity === UserEntity ? user : null;
            },
            getRepository: () => participantRepository
          });
        }
      }
    },
    participantRepository,
    groupService: {
      getGroupIdsByUserId: async id => groups.get(id) || [],
      getAdminGroupIdsByUserId: async id => adminGroups.get(id) || []
    },
    userPrivilegeService: { userHasPrivilege: async () => false }
  });
  const action = (actor, action, userId) => service.saveParticipation(actor, { contestId: contest.id, action, userId });
  return {
    now,
    user,
    proctor,
    unrelatedAdmin,
    host,
    contest,
    service,
    action,
    groups,
    registrations,
    setConflict: value => {
      conflicting = value;
    }
  };
}

test("group members enter competition mode before registering and receive announcement only", async () => {
  const { user, unrelatedAdmin, proctor, contest, service } = fixture();
  assert.deepEqual(await service.getContestAccessRestriction(user), [contest]);
  assert.deepEqual(await service.getContestAccessRestriction(unrelatedAdmin), [contest]);
  assert.deepEqual(await service.getContestAccessRestriction(proctor), []);
  assert.equal(await service.userHasPermission(user, contest, Permission.ViewAnnouncement), true);
  assert.equal(await service.userHasPermission(user, contest, Permission.View), false);
  assert.equal(await service.userHasPermission(user, contest, Permission.ViewRanklist), false);
  assert.deepEqual(service.getContestListMeta(contest).problemIds, []);
  const guard = new ContestAccessGuard(service);
  const request = path => ({
    switchToHttp: () => ({ getRequest: () => ({ path, session: { user }, body: { contestId: 10 } }) })
  });
  assert.equal(await guard.canActivate(request("/api/contest/saveContestParticipation")), true);
  assert.equal(await guard.canActivate(request("/api/problem/queryProblemSet")), false);

  const controller = Object.assign(Object.create(ContestController.prototype), {
    contestService: service,
    userService: {
      findUserById: async () => ({}),
      getUserMeta: async user => user,
      findUsersByExistingIds: async () => []
    },
    groupService: { findGroupsByExistingIds: async () => [], getGroupMeta: async group => group }
  });
  const result = await controller.getContest(user, { contestId: contest.id });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.meta.problemIds, []);
  assert.equal(result.permissions.canJoin, true);
  assert.equal(result.permissions.canSubmit, false);
});

test("creating a contest deduplicates the selected groups, and old clients can still save a single group", async () => {
  const { host, service, now } = fixture();
  service.userPrivilegeService.userHasPrivilege = async () => true;
  service.groupService.groupExists = async id => id === 20 || id === 30;
  service.userService = { findUsersByExistingIds: async () => [] };
  service.problemService = { findProblemsByExistingIds: async () => [] };
  service.contestRepository.save = async contest => contest;
  const request = {
    title: "Groups",
    startTime: new Date(now),
    endTime: new Date(now + 10000),
    problemIds: [],
    adminIds: [],
    type: "acm",
    isPublic: true
  };
  const modern = await service.saveContest(host, { ...request, groupIds: [20, 30, 20] });
  assert.deepEqual(modern.groupIds, [20, 30]);
  assert.equal(modern.groupId, null);
  assert.equal(await service.saveContest(host, { ...request, groupIds: [20, 40] }), "NO_SUCH_GROUP");
  const legacy = await service.saveContest(host, { ...request, groupId: 20 });
  assert.equal(legacy.groupId, 20);
  assert.equal(legacy.groupIds, null);
});

test("the session schedules locking at the start of an upcoming group contest even without registration", async () => {
  const { user, proctor, service, contest, now } = fixture();
  contest.startTime = new Date(now + 60000);
  contest.endTime = new Date(now + 120000);
  assert.deepEqual(await service.getContestRestrictionSchedule(user), {
    active: [],
    nextChangeAt: contest.startTime
  });
  assert.deepEqual(await service.getContestRestrictionSchedule(proctor), { active: [], nextChangeAt: undefined });
});

test("locks and archive eligibility follow a confirmed registration after a group transfer", async () => {
  const { user, contest, service, action, now, registrations, groups } = fixture();
  assert.equal(await action(user, "join"), undefined);
  assert.equal(await action(user, "join"), undefined);
  assert.equal(registrations.size, 1);
  const first = [...registrations.values()][0];
  assert.equal(await service.canSubmitInContest(user, contest, "official", new Date(+first.joinedAt - 1)), false);
  groups.set(user.id, [40]);
  assert.deepEqual(await service.getContestAccessRestriction(user), [contest]);
  assert.equal(await service.canSubmitInContest(user, contest, "official", first.joinedAt), true);
  contest.endTime = new Date(now - 11 * 60 * 1000);
  assert.equal(await service.userHasPermission(user, contest, Permission.View), true);
  assert.equal(await service.userHasPermission({ id: 3 }, contest, Permission.ViewAnnouncement), false);
  assert.equal(await service.canSubmitInContest(user, contest, "post_contest"), true);
});

test("overlap, cancellation and withdrawal use different boundaries and authorize the actor", async () => {
  const { user, host, proctor, contest, service, action, now, registrations, setConflict } = fixture();
  contest.startTime = new Date(now + 30000);
  setConflict(true);
  assert.equal(await action(user, "join"), "SCHEDULE_CONFLICT");
  assert.equal(await action(proctor, "join"), "PERMISSION_DENIED");
  setConflict(false);
  assert.equal(await action(user, "join"), undefined);
  assert.equal(await action(user, "cancel"), undefined);
  assert.equal(registrations.size, 0);
  assert.equal(await action(user, "join"), undefined);
  contest.startTime = new Date(now - 30000);
  assert.equal(await action(user, "cancel"), "REGISTRATION_CLOSED");
  assert.equal(await action(proctor, "withdraw", user.id), "PERMISSION_DENIED");
  assert.equal(await action(host, "withdraw", user.id), undefined);
  const row = [...registrations.values()][0];
  assert.equal(await service.canSubmitInContest(user, contest, "official", row.withdrawnAt), false);
  assert.deepEqual(await service.getContestAccessRestriction(user), [contest]);
  assert.equal(await action(user, "join"), "REGISTRATION_CLOSED");
});

test("proctors can read all submissions for their contest but member administration alone does not grant access", async () => {
  const { contest, service, user, proctor, unrelatedAdmin } = fixture();
  const submissionService = Object.assign(Object.create(SubmissionService.prototype), {
    contestService: service,
    groupService: { isGroupAdminOfUser: async () => true },
    userService: { findUserById: async id => (id === proctor.id ? proctor : unrelatedAdmin) }
  });
  const submission = { contestId: contest.id, submitterId: user.id, problemId: 101 };
  assert.equal(await submissionService.userHasPermission(proctor, submission, "View"), true);
  assert.equal(await submissionService.canReadProgress(proctor.id, submission), true);
  assert.equal(await submissionService.userHasPermission(unrelatedAdmin, submission, "View"), false);
  assert.equal(await submissionService.userHasPermission(user, submission, "View"), false);
  assert.equal(await service.canSubmitInContest(proctor, contest, "official"), false);
  assert.deepEqual(await service.getRegisteredContestSubmissionScope(proctor, [contest]), {
    userId: proctor.id,
    accessible: [contest.id],
    monitored: [contest.id]
  });
});
