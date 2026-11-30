import { Inject, forwardRef } from "@nestjs/common";
import { WebSocketGateway, WebSocketServer, OnGatewayConnection, OnGatewayDisconnect } from "@nestjs/websockets";

import { Server, Socket } from "socket.io"; // eslint-disable-line import/no-extraneous-dependencies
import jwt from "jsonwebtoken";
import { diff } from "jsondiffpatch";
import SocketIOParser from "socket.io-msgpack-parser";

import { logger } from "@/logger";
import { ConfigService } from "@/config/config.service";

import { MetricsService } from "@/metrics/metrics.service";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import { SubmissionService } from "./submission.service";
import { SubmissionStatus } from "./submission-status.enum";
import { SubmissionEventType } from "./submission-progress.service";

import { SubmissionBasicMetaDto } from "./dto";

export enum SubmissionProgressSubscriptionType {
  Meta,
  Detail
}

export interface SubmissionProgressSubscription {
  type: SubmissionProgressSubscriptionType;
  viewerId: number;
  submissionIds: number[];
  hideResultSubmissionIds?: number[];
  hideTestcaseDetailsSubmissionIds?: number[];
  watchChanges?: boolean;
}

interface SubmissionProgressMessage {
  // These properties exist if NOT finished
  // "progressMeta" always exists while "progressDetail" only exists when the client subscribes the detail
  // null if the task is still waiting in queue
  progressMeta?: {
    progressType: SubmissionProgressType;
    resultMeta?: SubmissionBasicMetaDto;
  };
  // status and score are not calculated to reduce server load
  progressDetail?: SubmissionProgress;
}

// TODO: This should be refactored if we add hack, custom judge, etc
//       Maybe refactor to a general "task progress"
@WebSocketGateway({
  maxHttpBufferSize: 1e9,
  namespace: "submission-progress",
  path: "/api/socket",
  transports: ["websocket"],
  parser: SocketIOParser
})
export class SubmissionProgressGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private server: Server;

  private secret: string;

  // We don't use Socket.IO rooms since we push message additionally
  // rooms: each set is created on first joins and deleted on last leaves
  private rooms: Map<string, Set<string>> = new Map();

  // clientJoinedRooms: each set is created and deleted on the client connects and disconnects
  private clientJoinedRooms: Map<string, Set<string>> = new Map();

  // This map of arraies is used to store the last message sent to each client,
  // to help us calculate the delta with jsondiffpatch
  // clientId => (submissionId => message)
  private clientLastMessages: Map<string, Map<number, SubmissionProgressMessage>> = new Map();

  private clientHiddenResultSubmissionIds: Map<string, Set<number>> = new Map();

  private clientHiddenTestcaseDetailsSubmissionIds: Map<string, Set<number>> = new Map();

  private clients = new Map<string, { socket: Socket; viewerId: number; watchChanges?: boolean }>();

  constructor(
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissionService: SubmissionService,
    private readonly metricsService: MetricsService
  ) {
    // Use a different key with session secret to prevent someone attempt to use the session key
    // as subscription key
    this.secret = `${this.configService.config.security.sessionSecret}SubmissionProgress`;
  }

  private readonly metricCurrentClientCount = this.metricsService.gauge(
    "syzoj_ng_submission_progress_current_client_count"
  );

  private readonly metricTotalClientConnected = this.metricsService.gauge(
    "syzoj_ng_submission_progress_total_client_connected"
  );

  private readonly metricTotalMessageDelivered = this.metricsService.counter(
    "syzoj_ng_submission_progress_total_message_delivered"
  );

  // A signed viewer ID lets each event recheck current permissions, including loss of the last ordinary pass.
  encodeSubscription(subscription: SubmissionProgressSubscription): string {
    return jwt.sign(subscription, this.secret, { expiresIn: "5m" });
  }

  decodeSubscription(subscriptionKey: string): SubmissionProgressSubscription {
    try {
      return jwt.verify(subscriptionKey, this.secret) as SubmissionProgressSubscription;
    } catch {
      logger.log("Invalid submission progress subscription");
      return null;
    }
  }

  private getRoom(subscriptionType: SubmissionProgressSubscriptionType, submissionId: number) {
    return `${subscriptionType}_${submissionId}`;
  }

  private joinRoom(client: Socket, room: string) {
    logger.log(`Joining client ${client.id} to room ${room}`);
    const joinedRooms = this.clientJoinedRooms.get(client.id);
    if (!joinedRooms) {
      // Already disconnected
      return;
    }

    joinedRooms.add(room);
    if (!this.rooms.has(room)) this.rooms.set(room, new Set());
    this.rooms.get(room).add(client.id);
  }

  private leaveRoom(client: Socket, room: string) {
    logger.log(`Leaving client ${client.id} from room ${room}`);
    const joinedRooms = this.clientJoinedRooms.get(client.id);
    if (!joinedRooms) {
      // Already disconnected
      return;
    }

    joinedRooms.delete(room);
    const roomClients = this.rooms.get(room);
    if (!roomClients) {
      // Already leaved and room became empty
      return;
    }
    roomClients.delete(client.id);
    if (roomClients.size === 0) this.rooms.delete(room);

    if (joinedRooms.size === 0) client.disconnect(true);
  }

  private clearRoom(room: string) {
    const roomClients = this.rooms.get(room);
    if (!roomClients) return;
    for (const client of roomClients) {
      const joinedRooms = this.clientJoinedRooms.get(client);
      joinedRooms?.delete(room);
      if (joinedRooms?.size === 0) this.clients.get(client)?.socket.disconnect();
    }
    this.rooms.delete(room);
  }

  private getHiddenSubmissionStatus(): SubmissionStatus {
    return "Submitted" as SubmissionStatus;
  }

  private sanitizeMeta(meta: SubmissionBasicMetaDto): SubmissionBasicMetaDto {
    if (!meta) return meta;
    return {
      ...meta,
      score: null,
      status: this.getHiddenSubmissionStatus(),
      timeUsed: null,
      memoryUsed: null
    };
  }

  private sanitizeProgress(progress: SubmissionProgress): SubmissionProgress {
    if (!progress) return progress;
    return {
      progressType: SubmissionProgressType.Finished,
      status: this.getHiddenSubmissionStatus(),
      score: null
    };
  }

  private sanitizeTestcaseDetails(progress: SubmissionProgress): SubmissionProgress {
    if (!progress) return progress;

    const sanitizeTestcaseResult = (testcaseResult: unknown): unknown => {
      if (!testcaseResult || typeof testcaseResult !== "object") return testcaseResult;

      const sanitized = { ...(testcaseResult as Record<string, unknown>) };
      delete sanitized.input;
      delete sanitized.output;
      delete sanitized.userOutput;

      if (sanitized.testcaseInfo && typeof sanitized.testcaseInfo === "object") {
        const testcaseInfo = { ...(sanitized.testcaseInfo as Record<string, unknown>) };
        delete testcaseInfo.inputFile;
        delete testcaseInfo.outputFile;
        delete testcaseInfo.userOutputFilename;
        sanitized.testcaseInfo = testcaseInfo;
      }

      return sanitized;
    };

    return {
      ...progress,
      testcaseResult:
        progress.testcaseResult &&
        Object.fromEntries(
          Object.entries(progress.testcaseResult).map(([testcaseHash, testcaseResult]) => [
            testcaseHash,
            sanitizeTestcaseResult(testcaseResult)
          ])
        )
    };
  }

  private sanitizeMessageForClient(
    clientId: string,
    submissionId: number,
    message: SubmissionProgressMessage
  ): SubmissionProgressMessage {
    if (this.clientHiddenResultSubmissionIds.get(clientId)?.has(submissionId)) {
      const resultMeta = this.sanitizeMeta(message.progressMeta?.resultMeta);
      return {
        progressMeta: message.progressMeta && {
          progressType: message.progressMeta.progressType,
          resultMeta
        },
        progressDetail: this.sanitizeProgress(message.progressDetail)
      };
    }

    if (this.clientHiddenTestcaseDetailsSubmissionIds.get(clientId)?.has(submissionId)) {
      return {
        progressMeta: message.progressMeta,
        progressDetail: this.sanitizeTestcaseDetails(message.progressDetail)
      };
    }

    return message;
  }

  // sendMessage: send a message to a client or a room of clients
  private sendMessage(to: Socket | string, submissionId: number, message: SubmissionProgressMessage) {
    // sendTo: calculate the message delta and send to a specfied client
    const sendTo = (clientId: string) => {
      const lastMessageBySubmissionId = this.clientLastMessages.get(clientId);
      if (!lastMessageBySubmissionId) {
        // Already disconnected
        return;
      }

      const visibleMessage = this.sanitizeMessageForClient(clientId, submissionId, message);
      const lastMessage = lastMessageBySubmissionId.get(submissionId);
      const delta = diff(lastMessage, visibleMessage);
      lastMessageBySubmissionId.set(submissionId, visibleMessage);
      if (delta) {
        this.metricTotalMessageDelivered.inc();
        this.server.to(clientId).emit("message", submissionId, delta);
      }
    };

    if (typeof to === "object") sendTo(to.id);
    else for (const client of this.rooms.get(to) || []) sendTo(client);
  }

  handleDisconnect(client: Socket): void {
    const rooms = this.clientJoinedRooms.get(client.id);
    if (rooms) {
      this.metricCurrentClientCount.dec();
      this.clientJoinedRooms.delete(client.id);
      for (const room of rooms) {
        this.rooms.get(room)?.delete(client.id);
      }
    }
    this.clientLastMessages.delete(client.id);
    this.clientHiddenResultSubmissionIds.delete(client.id);
    this.clientHiddenTestcaseDetailsSubmissionIds.delete(client.id);
    this.clients.delete(client.id);
  }

  async handleConnection(client: Socket): Promise<void> {
    const subscription = this.decodeSubscription(client.handshake.query.subscriptionKey as string);
    if (!subscription?.viewerId) {
      client.disconnect(true);
      return;
    }

    this.metricCurrentClientCount.inc();
    this.metricTotalClientConnected.inc();

    this.clientJoinedRooms.set(client.id, new Set());
    this.clients.set(client.id, {
      socket: client,
      viewerId: subscription.viewerId,
      watchChanges: subscription.watchChanges
    });
    this.clientLastMessages.set(client.id, new Map());
    this.clientHiddenResultSubmissionIds.set(client.id, new Set(subscription.hideResultSubmissionIds || []));
    this.clientHiddenTestcaseDetailsSubmissionIds.set(
      client.id,
      new Set(subscription.hideTestcaseDetailsSubmissionIds || [])
    );

    // Join the rooms first to prevent missing the finished message
    for (const submissionId of subscription.submissionIds) {
      this.joinRoom(client, this.getRoom(subscription.type, submissionId));
    }

    // Send messages for the already finished submissions
    await Promise.all(
      subscription.submissionIds.map(async submissionId => {
        const submission = await this.submissionService.findSubmissionById(submissionId);

        // Submission deleted?
        if (!submission || !(await this.submissionService.canReadProgress(subscription.viewerId, submission))) {
          this.leaveRoom(client, this.getRoom(subscription.type, submissionId));
          return;
        }

        if (submission.status === SubmissionStatus.Pending) return;

        // This submission has already finished

        const basicMeta = await this.submissionService.getSubmissionBasicMeta(submission);

        switch (subscription.type) {
          case SubmissionProgressSubscriptionType.Meta:
            this.sendMessage(client, submissionId, {
              progressMeta: {
                progressType: SubmissionProgressType.Finished,
                resultMeta: basicMeta
              }
            });
            break;
          case SubmissionProgressSubscriptionType.Detail: {
            const submissionDetail = await this.submissionService.getSubmissionDetail(submission);
            const recentlyFinishedFirstAccepted = await this.submissionService.getRecentlyFinishedFirstAccepted(
              submission.id
            );
            this.sendMessage(client, submissionId, {
              progressMeta: {
                progressType: SubmissionProgressType.Finished,
                resultMeta: basicMeta
              },
              progressDetail:
                recentlyFinishedFirstAccepted == null
                  ? submissionDetail.result
                  : { ...submissionDetail.result, isFirstAccepted: recentlyFinishedFirstAccepted }
            });
            break;
          }
          default:
        }

        if (!subscription.watchChanges) this.leaveRoom(client, this.getRoom(subscription.type, submissionId));
      })
    );
  }

  async onSubmissionEvent(
    submissionId: number,
    type: SubmissionEventType,
    // progress == null only when type === SubmissionEventType.(Deleted or Canceled)
    progress?: SubmissionProgress
  ): Promise<void> {
    const isDeleted = type === SubmissionEventType.Deleted;
    const isCanceled = !isDeleted && !progress;

    const progressType = isDeleted || isCanceled ? SubmissionProgressType.Finished : progress.progressType;

    const isFinished = progressType === SubmissionProgressType.Finished;

    if (!isDeleted) {
      // If the progressType is "Finished", it's called after database updated
      const metaRoom = this.getRoom(SubmissionProgressSubscriptionType.Meta, submissionId);
      const detailRoom = this.getRoom(SubmissionProgressSubscriptionType.Detail, submissionId);
      if (!this.rooms.has(metaRoom) && !this.rooms.has(detailRoom)) return;
      const submission = await this.submissionService.findSubmissionById(submissionId);
      await Promise.all(
        [metaRoom, detailRoom].flatMap(room =>
          [...(this.rooms.get(room) ?? [])].map(async id => {
            const client = this.clients.get(id);
            if (
              client &&
              (!submission || !(await this.submissionService.canReadProgress(client.viewerId, submission)))
            ) {
              this.leaveRoom(client.socket, room);
            }
          })
        )
      );
      const basicMeta =
        submission && isFinished ? await this.submissionService.getSubmissionBasicMeta(submission) : undefined;

      this.sendMessage(this.getRoom(SubmissionProgressSubscriptionType.Meta, submissionId), submissionId, {
        progressMeta: {
          progressType,
          resultMeta: basicMeta
        }
      });
      this.sendMessage(this.getRoom(SubmissionProgressSubscriptionType.Detail, submissionId), submissionId, {
        progressMeta: {
          progressType,
          resultMeta: basicMeta
        },
        progressDetail: progress
      });
    }

    if (isFinished) {
      this.clearRoom(this.getRoom(SubmissionProgressSubscriptionType.Meta, submissionId));
      const detailRoom = this.getRoom(SubmissionProgressSubscriptionType.Detail, submissionId);
      if (isDeleted) this.clearRoom(detailRoom);
      else {
        for (const id of this.rooms.get(detailRoom) ?? []) {
          const client = this.clients.get(id);
          if (client && !client.watchChanges) this.leaveRoom(client.socket, detailRoom);
        }
      }
    }
  }
}
