const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

require("reflect-metadata");
require("tsconfig-paths").register({ baseUrl: path.resolve(__dirname, "../dist"), paths: { "@/*": ["*"] } });

const { ProblemHackProfileEntity } = require("../dist/hack/hack.entity");
const { ProblemController } = require("../dist/problem/problem.controller");
const { ProblemService, ProblemPermissionType } = require("../dist/problem/problem.service");

test("the problem detail projects Hack support for authorized viewers of local Traditional problems", async () => {
  const problem = { id: 20, type: "Traditional", submissionMethod: "Local", isPublic: true };
  let profileEnabled = true;
  let profileReads = 0;
  const problemService = Object.assign(Object.create(ProblemService.prototype), {
    connection: {
      getRepository(entity) {
        assert.equal(entity, ProblemHackProfileEntity);
        return {
          async countBy(where) {
            assert.deepEqual(where, { problemId: 20, enabled: true });
            profileReads++;
            return Number(profileEnabled);
          }
        };
      }
    },
    findProblemById: async () => problem,
    userHasPermission: async (user, resource, permission) => {
      assert.equal(user, null);
      assert.equal(permission, ProblemPermissionType.View);
      return resource.isPublic;
    },
    getProblemMeta: async () => ({ id: problem.id }),
    getProblemPreprocessedJudgeInfo: async () => [{}, false]
  });
  const controller = Object.assign(Object.create(ProblemController.prototype), { problemService });
  const request = { id: problem.id, judgeInfo: true, judgeInfoToBePreprocessed: true };

  const enabledProblem = await controller.getProblem(null, request);
  assert.deepEqual(enabledProblem, { meta: { id: 20 }, judgeInfo: {}, submittable: false, hackEnabled: true });

  problem.submissionMethod = undefined;
  assert.equal((await controller.getProblem(null, request)).hackEnabled, true);
  profileEnabled = false;
  assert.equal((await controller.getProblem(null, request)).hackEnabled, false);
  assert.equal(profileReads, 3);

  profileEnabled = true;
  problem.submissionMethod = "Codeforces";
  assert.equal((await controller.getProblem(null, request)).hackEnabled, false);
  problem.submissionMethod = "Local";
  problem.type = "Interaction";
  assert.equal((await controller.getProblem(null, request)).hackEnabled, false);
  problem.type = "Traditional";
  assert.equal((await controller.getProblem(null, { id: problem.id })).hackEnabled, undefined);
  problem.isPublic = false;
  assert.deepEqual(await controller.getProblem(null, request), { error: "PERMISSION_DENIED" });
  assert.equal(profileReads, 3);
});
