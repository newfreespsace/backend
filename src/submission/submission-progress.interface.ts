import { JudgeTaskProgress } from "@/judge/judge-task-progress.interface";
import type { ExtraTestResult } from "@/hack/extra-test.types";

import { SubmissionStatus } from "./submission-status.enum";
import { SubmissionResultOmittableString } from "./submission-testcase-result-omittable-string.interface";

export enum SubmissionProgressType {
  Preparing = "Preparing",
  Compiling = "Compiling",
  Running = "Running",
  Finished = "Finished"
}

export interface SubmissionTestcaseResult {}

interface TestcaseProgressReference {
  // If !waiting && !running && !testcaseHash, it's "Skipped"
  waiting?: boolean;
  running?: boolean;
  testcaseHash?: string;
}

export interface SubmissionProgress<TestcaseResult extends SubmissionTestcaseResult = SubmissionTestcaseResult>
  extends JudgeTaskProgress {
  progressType: SubmissionProgressType;

  // Only valid when finished
  status?: SubmissionStatus;
  score?: number;
  totalOccupiedTime?: number;
  extraTestsVersion?: string;

  extraTests?: ExtraTestResult;

  // Only attached to the short-lived finished progress event. It is deliberately
  // added after the judge result is saved, so it isn't persisted in submission_detail.result.
  isFirstAccepted?: boolean;

  compile?: {
    compileTaskHash: string;
    success: boolean;
    message: SubmissionResultOmittableString;
  };

  systemMessage?: SubmissionResultOmittableString;

  // testcaseHash
  // ->
  // result
  testcaseResult?: Record<string, TestcaseResult>;
  samples?: TestcaseProgressReference[];
  subtasks?: {
    score: number;
    fullScore: number;
    testcases: TestcaseProgressReference[];
  }[];
}
