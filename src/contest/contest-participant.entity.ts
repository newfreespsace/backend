import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { UserEntity } from "@/user/user.entity";

import { ContestEntity } from "./contest.entity";

@Entity("contest_participant")
@Index(["userId", "contestId"])
export class ContestParticipantEntity {
  @PrimaryColumn()
  contestId: number;

  @PrimaryColumn()
  userId: number;

  @ManyToOne(() => ContestEntity, { onDelete: "CASCADE" })
  @JoinColumn()
  contest: Promise<ContestEntity>;

  @ManyToOne(() => UserEntity, { onDelete: "CASCADE" })
  @JoinColumn()
  user: Promise<UserEntity>;

  @Column({ type: "datetime", precision: 3 })
  joinedAt: Date;

  @Column({ type: "datetime", precision: 3, nullable: true })
  withdrawnAt: Date | null;
}
