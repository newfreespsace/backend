import type { EntityManager } from "typeorm";

import { ProblemEntity, ProblemType } from "@/problem/problem.entity";
import { SubmissionMethod } from "@/remote-judge/remote-judge.types";
import type { SubmissionEntity } from "@/submission/submission.entity";
import type { SubmissionProgress } from "@/submission/submission-progress.interface";
import type { SubmissionStatus } from "@/submission/submission-status.enum";
import type { SubmissionTaskExtraInfo } from "@/submission/submission.service";
import type { JudgeTask } from "@/judge/judge-queue.service";

export const extraTestLock = (id: number) => `ProblemExtraTests_${id}`;

export function isExtraTestProblem(problem: ProblemEntity) {
  return (
    problem?.type === ProblemType.Traditional &&
    (!problem.submissionMethod || problem.submissionMethod === SubmissionMethod.Local)
  );
}

export function isExtraTestSubmission(problem: ProblemEntity, submission: SubmissionEntity) {
  return isExtraTestProblem(problem) && !submission.contestId && !submission.remote && !submission.remoteKey;
}

export interface ExtraTestPlan {
  version: string;
  baseRevision: string;
  caseIds: number[];
  replayBase?: boolean;
  reportTestcaseDetails?: boolean;
}

export interface ExtraTestResult {
  version: string;
  baseRevision?: string;
  ordinaryScore: number;
  ordinaryStatus: SubmissionStatus;
  testcases?: (SubmissionStatus | "Waiting" | "Running" | "Skipped")[];
  testcaseDetails?: Record<number, { caseId: number; testcaseHash: string }>;
  failedCaseId?: number;
  verdict?: SubmissionStatus;
}

export interface ExtraTestDispatcher {
  watchesSubmission(problem: ProblemEntity, submission: SubmissionEntity): Promise<boolean>;
  forSubmission(
    problem: ProblemEntity,
    submission: SubmissionEntity,
    taskInfo: SubmissionTaskExtraInfo
  ): Promise<ExtraTestPlan | undefined>;
  currentVersion(problemId: number, manager?: EntityManager): Promise<string | undefined>;
  getCase(id: number): Promise<{ input: Buffer; output: Buffer } | null>;
  claim(worker: string): Promise<JudgeTask<SubmissionTaskExtraInfo> | null>;
  heartbeat(worker: string, taskId: string): Promise<boolean>;
  finish(worker: string, taskId: string, progress: SubmissionProgress): Promise<boolean>;
}
