import { ApiProperty } from "@nestjs/swagger";

import { IsEnum, IsInt, IsOptional, Min } from "class-validator";

export enum ContestParticipationAction {
  Join = "join",
  Cancel = "cancel",
  Withdraw = "withdraw"
}

export enum ContestParticipationError {
  NO_SUCH_CONTEST = "NO_SUCH_CONTEST",
  PERMISSION_DENIED = "PERMISSION_DENIED",
  REGISTRATION_CLOSED = "REGISTRATION_CLOSED",
  SCHEDULE_CONFLICT = "SCHEDULE_CONFLICT",
  NOT_REGISTERED = "NOT_REGISTERED"
}

export class SaveContestParticipationRequestDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  contestId: number;

  @ApiProperty({ enum: ContestParticipationAction })
  @IsEnum(ContestParticipationAction)
  action: ContestParticipationAction;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  userId?: number;
}

export class SaveContestParticipationResponseDto {
  @ApiProperty({ enum: ContestParticipationError, required: false })
  error?: ContestParticipationError;
}
