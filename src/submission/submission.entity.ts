import { Entity, PrimaryGeneratedColumn, Index, ManyToOne, Column, JoinColumn, OneToOne } from "typeorm";

import { UserEntity } from "@/user/user.entity";
import { ProblemEntity } from "@/problem/problem.entity";

import { RemoteSubmissionInfo } from "@/remote-judge/remote-judge.types";

import { SubmissionStatus } from "./submission-status.enum";
import { SubmissionDetailEntity } from "./submission-detail.entity";

export enum ContestSubmissionPhase {
  Official = "official",
  PostContest = "post_contest"
}

@Entity("submission")
@Index(["isPublic", "problemId", "submitterId", "status", "codeLanguage"])
@Index(["isPublic", "problemId", "status", "codeLanguage"])
@Index(["isPublic", "problemId", "codeLanguage", "submitterId"])
@Index(["isPublic", "submitterId", "status", "codeLanguage"])
@Index(["isPublic", "codeLanguage", "submitterId"])
@Index(["isPublic", "status", "codeLanguage"])
@Index(["problemId", "submitterId"])
@Index(["problemId", "submitterId", "status", "submitTime"])
@Index(["submitterId", "status"])
@Index(["submitTime", "submitterId"])
export class SubmissionEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "varchar", length: 180, nullable: true })
  @Index({ unique: true })
  remoteKey: string;

  @Column({ type: "json", nullable: true })
  remote: RemoteSubmissionInfo;

  // An uuid to identify the judge task of the submission
  // (different for each rejudge, cleared on finish judging)
  @Column({ type: "varchar", nullable: true, length: 36 })
  @Index()
  taskId: string;

  @Column({ type: "varchar", length: 36, nullable: true })
  judgeResultRevision: string;

  @Column({ type: "varchar", length: 36, nullable: true })
  extraTestsRevision?: string;

  // By default it equals to the problem's isPublic
  @Column({ type: "boolean" })
  @Index()
  isPublic: boolean;

  // Start: Fields for "some of the problem types" only
  @Column({ type: "varchar", nullable: true, length: 20 })
  @Index()
  codeLanguage: string;

  @Column({ type: "integer", nullable: true })
  answerSize: number;

  @Column({ type: "integer", nullable: true })
  timeUsed: number;

  @Column({ type: "integer", nullable: true })
  memoryUsed: number;
  // End: Fields for "some of the problem types" only

  @Column({ type: "integer", nullable: true })
  @Index()
  score: number;

  @Column({ type: "enum", enum: SubmissionStatus })
  @Index()
  status: SubmissionStatus;

  // For backward compatibility it's nullable
  @Column({ type: "integer", nullable: true })
  totalOccupiedTime: number;

  @Column({ type: "datetime" })
  @Index()
  submitTime: Date;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn()
  problem: Promise<ProblemEntity>;

  @Column()
  @Index()
  problemId: number;

  @Column({ type: "integer", nullable: true })
  @Index()
  contestId: number;

  @Column({ type: "integer", nullable: true })
  contestProblemIndex: number;

  @Column({ type: "enum", enum: ContestSubmissionPhase, nullable: true })
  @Index()
  contestPhase: ContestSubmissionPhase;

  @ManyToOne(() => UserEntity)
  @JoinColumn()
  submitter: Promise<UserEntity>;

  @Column()
  @Index()
  submitterId: number;

  @OneToOne(() => SubmissionDetailEntity, submissionDetail => submissionDetail.submission)
  detail: Promise<SubmissionDetailEntity>;
}
