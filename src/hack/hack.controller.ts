import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseEnumPipe,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  StreamableFile
} from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from "@nestjs/swagger";

import { Type } from "class-transformer";
import type { Request, Response } from "express"; // eslint-disable-line import/no-extraneous-dependencies
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from "class-validator";

import { CodeLanguage } from "@/code-language/code-language.type";
import { CurrentUser } from "@/common/user.decorator";
import { UserEntity } from "@/user/user.entity";

import { HackService } from "./hack.service";
import { HACK_INPUT_MAX, HACK_TEXT_MAX } from "./hack.types";

enum HackFileKind {
  Input = "input",
  Output = "output"
}

class IdDto {
  @IsInt()
  @Min(1)
  id: number;
}

class HistoryDto extends IdDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  before?: number;
}

class TargetsDto {
  @IsInt()
  @Min(1)
  problemId: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  contestId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  before?: number;
}

class TargetDto extends IdDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  contestId?: number;
}

class CreateDto extends IdDto {
  @IsString()
  @MaxLength(HACK_TEXT_MAX)
  input: string;
}

class MineDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  before?: number;
}

class DownloadDto extends IdDto {
  @IsBoolean()
  input: boolean;

  @IsBoolean()
  output: boolean;
}

class RevokeDto extends IdDto {
  @IsString()
  @Length(1, 500)
  reason: string;
}

class ProgramDto {
  @IsEnum(CodeLanguage)
  language: CodeLanguage;

  @IsString()
  @Length(1, 128 * 1024)
  code: string;

  @IsObject()
  compileAndRunOptions: unknown;
}

class ReferenceProgramDto extends ProgramDto {
  @IsOptional()
  @IsBoolean()
  useStandardIo?: boolean;
}

class ProfileDto {
  @IsInt()
  @Min(1)
  problemId: number;

  @IsBoolean()
  enabled: boolean;

  @IsOptional()
  @IsBoolean()
  extraTestsEnabled?: boolean;

  @IsInt()
  @Min(1)
  @Max(HACK_INPUT_MAX)
  inputLimit: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ProgramDto)
  validator: ProgramDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ReferenceProgramDto)
  reference: ReferenceProgramDto;
}

class ExtraTestsDto {
  @IsInt()
  @Min(1)
  problemId: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  before?: number;
}

class RemoveExtraTestDto extends RevokeDto {
  @IsInt()
  @Min(1)
  problemId: number;
}

@ApiTags("Hack")
@ApiBearerAuth()
@Controller("hack")
export class HackController {
  constructor(private readonly hack: HackService) {}

  @Post("targets")
  async targets(@CurrentUser() user: UserEntity, @Body() request: TargetsDto) {
    return await this.hack.targets(user, request.problemId, request.contestId, request.before);
  }

  @Post("target")
  async target(@CurrentUser() user: UserEntity, @Body() request: TargetDto) {
    return { target: await this.hack.target(user, request.id, request.contestId) };
  }

  @Post("create")
  async create(@CurrentUser() user: UserEntity, @Body() request: CreateDto) {
    return await this.hack.create(user, request.id, request.input);
  }

  @Post("upload/:id")
  @ApiConsumes("application/octet-stream")
  @ApiBody({ schema: { type: "string", format: "binary" } })
  async upload(@CurrentUser() user: UserEntity, @Param("id", ParseIntPipe) id: number, @Req() request: Request) {
    if (!request.is("application/octet-stream")) throw new BadRequestException("HACK_INPUT_INVALID");
    return await this.hack.createFromFile(user, id, request, request.headers["content-length"]);
  }

  @Post("history")
  async history(@CurrentUser() user: UserEntity, @Body() request: HistoryDto) {
    return await this.hack.targetHistory(user, request.id, request.before);
  }

  @Post("mine")
  async mine(@CurrentUser() user: UserEntity, @Body() request: MineDto) {
    return await this.hack.mine(user, request.before, request.id);
  }

  @Post("download")
  async download(@CurrentUser() user: UserEntity, @Body() request: DownloadDto) {
    return await this.hack.download(user, request.id, request.input, request.output);
  }

  @Get("file/:id/:kind")
  @Header("Cache-Control", "private, no-store")
  async file(
    @CurrentUser() user: UserEntity,
    @Param("id", ParseIntPipe) id: number,
    @Param("kind", new ParseEnumPipe(HackFileKind)) kind: HackFileKind,
    @Query("own") own: string,
    @Res({ passthrough: true }) response: Response
  ) {
    const { stream, remaining } = await this.hack.downloadFile(user, id, kind, own === "true");
    if (remaining != null) {
      response.setHeader("X-Hack-Download-Remaining", remaining);
      response.setHeader("Access-Control-Expose-Headers", "X-Hack-Download-Remaining");
    }
    return new StreamableFile(stream, {
      disposition: `attachment; filename="hack-${id}.${kind === HackFileKind.Input ? "in" : "out"}"`
    });
  }

  @Get("extraTestFile/:problemId/:id/:kind")
  @Header("Cache-Control", "private, no-store")
  async extraTestFile(
    @CurrentUser() user: UserEntity,
    @Param("problemId", ParseIntPipe) problemId: number,
    @Param("id", ParseIntPipe) id: number,
    @Param("kind", new ParseEnumPipe(HackFileKind)) kind: HackFileKind
  ) {
    return new StreamableFile(await this.hack.downloadExtraTestFile(user, problemId, id, kind), {
      disposition: `attachment; filename="extra-${id}.${kind === HackFileKind.Input ? "in" : "out"}"`
    });
  }

  @Post("cancel")
  async cancel(@CurrentUser() user: UserEntity, @Body() request: IdDto) {
    return await this.hack.cancel(user, request.id);
  }

  @Post("revoke")
  async revoke(@CurrentUser() user: UserEntity, @Body() request: RevokeDto) {
    return await this.hack.revoke(user, request.id, request.reason);
  }

  @Post("profile")
  async profile(@CurrentUser() user: UserEntity, @Body() request: IdDto) {
    return await this.hack.getProfile(user, request.id);
  }

  @Post("saveProfile")
  async saveProfile(@CurrentUser() user: UserEntity, @Body() request: ProfileDto) {
    return await this.hack.saveProfile(user, request);
  }

  @Post("extraTests")
  async extraTests(@CurrentUser() user: UserEntity, @Body() request: ExtraTestsDto) {
    return await this.hack.listExtraTests(user, request.problemId, request.before);
  }

  @Post("removeExtraTest")
  async removeExtraTest(@CurrentUser() user: UserEntity, @Body() request: RemoveExtraTestDto) {
    return await this.hack.removeExtraTest(user, request.problemId, request.id, request.reason);
  }
}
