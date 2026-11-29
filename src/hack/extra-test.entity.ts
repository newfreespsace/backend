import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

import { ProblemEntity } from "@/problem/problem.entity";

@Entity("problem_extra_test")
@Index(["problemId", "configHash", "inputHash", "removedAt"])
export class ExtraTestEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  problemId: number;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "problemId" })
  problem: Promise<ProblemEntity>;

  @Column()
  sourceHackId: number;

  @Column({ length: 64 })
  configHash: string;

  @Column({ length: 64 })
  inputHash: string;

  @Column({ type: "longblob", nullable: true, select: false })
  input: Buffer;

  @Column({ type: "longblob", nullable: true, select: false })
  output: Buffer;

  @Column({ type: "datetime", nullable: true })
  @Index()
  removedAt: Date;
}

@Entity("problem_extra_test_batch")
export class ExtraTestBatchEntity {
  @PrimaryColumn()
  problemId: number;

  @ManyToOne(() => ProblemEntity, { onDelete: "CASCADE" })
  @JoinColumn({ name: "problemId" })
  problem: Promise<ProblemEntity>;

  @Column({ length: 36 })
  version: string;

  @Column({ type: "varchar", length: 64, nullable: true })
  configHash: string;

  @Column({ default: 0 })
  cursor: number;

  @Column({ default: 0 })
  lastSubmissionId: number;

  @Column({ default: 0 })
  failures: number;

  @Column({ type: "integer", nullable: true })
  refreshSubmissionId: number;

  @Column({ type: "integer", nullable: true })
  targetId: number;

  @Column({ type: "varchar", length: 36, nullable: true })
  targetRevision: string;

  @Column({ type: "varchar", length: 36, nullable: true })
  @Index({ unique: true })
  taskId: string;

  @Column({ type: "varchar", length: 64, nullable: true })
  worker: string;

  @Column({ type: "datetime", nullable: true })
  leaseUntil: Date;

  @Column({ type: "datetime", nullable: true })
  deadline: Date;

  @Column({ default: 0 })
  runs: number;
}
