import {
  BadRequestException, Body, Controller, Get, Header, Headers, Param, ParseUUIDPipe, Post,
  Query, StreamableFile, UseGuards,
} from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsObject,
  IsOptional, IsString, IsUUID, Matches, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';
import { Accounts, CurrentIdentity, OidcGuard, requireMfa, type Identity } from './auth.js';
import { Emergency } from './emergency.js';
import { availableOcrProviders, selectOcrProvider } from './ocr-policy.js';
import { PatientData, type EntryInput } from './patient-data.js';
import type { DocumentKind, TaskKind } from './generated/prisma/client.js';

const trim = ({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value;

class EntryDto implements EntryInput {
  @IsIn(['ALLERGY', 'CONDITION', 'MEDICATION', 'LAB_RESULT']) kind!: EntryInput['kind'];
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(180) title!: string;
  @IsOptional() @IsObject() details?: unknown;
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) occurredOn?: string;
}

export class VersionDto {
  @IsInt() @Min(0) version!: number;
}

class EditEntryDto extends EntryDto {
  @IsInt() @Min(0) version!: number;
}

class ArchiveEntryDto extends VersionDto {
  @IsBoolean() archived!: boolean;
}

class EntrySearch {
  @IsOptional() @IsUUID('4') after?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) q?: string;
}

class TimelineQuery extends EntrySearch {
  @IsOptional() @IsIn(['ALLERGY', 'CONDITION', 'MEDICATION', 'LAB_RESULT']) kind?: EntryInput['kind'];
  @IsOptional() @IsIn(['1']) archived?: '1';
}

class TaskDto {
  @IsIn(['APPOINTMENT', 'FOLLOW_UP', 'DOCUMENT', 'OTHER']) kind!: TaskKind;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(180) title!: string;
  @IsISO8601({ strict: true, strictSeparator: true }) @Matches(/T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/) dueAt!: string;
}

class TaskStateDto {
  @IsBoolean() completed!: boolean;
}

export class ApprovalDto extends VersionDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(16) @ValidateNested({ each: true }) @Type(() => EntryDto)
  rows!: EntryDto[];
}

class DocumentUploadQuery {
  @IsIn(['PRESCRIPTION', 'LAB_REPORT']) kind!: DocumentKind;
  @IsOptional() @IsString() provider?: string;
  @IsOptional() @Equals('1') consent?: '1';
}

class PublishDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ArrayUnique() @IsUUID('4', { each: true }) ids!: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsInt({ each: true }) @Min(0, { each: true }) versions?: number[];
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) name?: string;
  @Equals(true) consent!: true;
  @IsOptional() @IsBoolean() rotate?: boolean;
}

class LookupDto {
  @IsString() @Matches(/^[\w-]{43}$/) token!: string;
}

@UseGuards(OidcGuard)
@Controller('me')
export class MedicalController {
  constructor(private readonly accounts: Accounts, private readonly patients: PatientData, private readonly emergency: Emergency) {}

  @Get('medical-entries')
  async timeline(@CurrentIdentity() identity: Identity, @Query() query: TimelineQuery) {
    return this.patients.entries((await this.accounts.current(identity)).id, query.after, query.q, query.kind, query.archived === '1');
  }

  @Post('medical-entries/export')
  @Header('Content-Disposition', 'attachment; filename="medical-history.json"')
  async exportTimeline(@CurrentIdentity() identity: Identity) {
    requireMfa(identity, true);
    return this.patients.exportTimeline((await this.accounts.current(identity)).id);
  }

  @Get('overview')
  async overview(@CurrentIdentity() identity: Identity) {
    return this.patients.overview((await this.accounts.current(identity)).id);
  }

  @Get('activity')
  async activity(@CurrentIdentity() identity: Identity) {
    return this.patients.activity((await this.accounts.current(identity)).id);
  }

  @Get('tasks')
  async tasks(@CurrentIdentity() identity: Identity) {
    return this.patients.tasks((await this.accounts.current(identity)).id);
  }

  @Post('tasks')
  async addTask(@CurrentIdentity() identity: Identity, @Body() dto: TaskDto) {
    return this.patients.addTask((await this.accounts.current(identity)).id, dto);
  }

  @Post('tasks/:id/state')
  async setTask(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TaskStateDto) {
    return this.patients.setTask((await this.accounts.current(identity)).id, id, dto.completed);
  }

  @Post('medical-entries')
  async add(@CurrentIdentity() identity: Identity, @Body() dto: EntryDto) {
    return this.patients.add((await this.accounts.current(identity)).id, dto);
  }

  @Post('medical-entries/:id/edit')
  async edit(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EditEntryDto) {
    return this.patients.edit((await this.accounts.current(identity)).id, id, dto.version, dto);
  }

  @Post('medical-entries/:id/archive')
  async archive(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ArchiveEntryDto) {
    return this.patients.archive((await this.accounts.current(identity)).id, id, dto.version, dto.archived);
  }

  @Get('documents')
  async documents(@CurrentIdentity() identity: Identity) {
    return this.patients.listDocuments((await this.accounts.current(identity)).id);
  }

  @Get('documents/processing-options')
  async processingOptions(@CurrentIdentity() identity: Identity) {
    await this.accounts.current(identity);
    return { providers: availableOcrProviders() };
  }

  @Post('documents')
  async upload(@CurrentIdentity() identity: Identity, @Headers('content-type') type: unknown,
    @Query() query: DocumentUploadQuery, @Body() body: unknown) {
    if (typeof type !== 'string') throw new BadRequestException('Image type is unsupported');
    const user = await this.accounts.current(identity);
    return this.patients.upload(user.id, query.kind, body, type.split(';', 1)[0], selectOcrProvider(query.provider, query.consent));
  }

  @Get('documents/:id/image')
  async image(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string) {
    const bytes = await this.patients.image((await this.accounts.current(identity)).id, id);
    return new StreamableFile(bytes, { type: 'image/jpeg', length: bytes.length });
  }

  @Post('extractions/:id/approve')
  async approve(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApprovalDto) {
    return this.patients.review((await this.accounts.current(identity)).id, id, dto.version, dto.rows);
  }

  @Post('extractions/:id/reject')
  async reject(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VersionDto) {
    return this.patients.review((await this.accounts.current(identity)).id, id, dto.version, null);
  }

  @Get('emergency')
  async current(@CurrentIdentity() identity: Identity) {
    return this.emergency.current((await this.accounts.current(identity)).id);
  }

  @Get('emergency/entries')
  async emergencyEntries(@CurrentIdentity() identity: Identity, @Query() query: EntrySearch) {
    return this.patients.entries((await this.accounts.current(identity)).id, query.after, query.q, undefined, false, true);
  }

  @Post('emergency')
  async publish(@CurrentIdentity() identity: Identity, @Body() dto: PublishDto) {
    requireMfa(identity, true);
    return this.emergency.publish((await this.accounts.current(identity)).id, dto.ids, dto.name, dto.rotate ?? false, dto.versions);
  }

  @Post('emergency/revoke')
  async revoke(@CurrentIdentity() identity: Identity) {
    return this.emergency.revoke((await this.accounts.current(identity)).id);
  }
}

@Controller('emergency')
export class EmergencyController {
  constructor(private readonly emergency: Emergency) {}

  @Post('lookup')
  @Header('X-Robots-Tag', 'noindex, nofollow, noarchive')
  @Header('Referrer-Policy', 'no-referrer')
  lookup(@Body() dto: LookupDto) {
    return this.emergency.lookup(dto.token);
  }
}
