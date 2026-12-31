import { WebSocket } from "ws";
import type { EOSAuth } from "../egs-auth/index.js";
import { loginToPsynet } from "./psynetauth.js";
import { generatePsySig } from "./psysig.js";
import logger from "../session-logger.js";
import type { VersionConfiguration } from "./versionconfig.js";

type TimeoutId = ReturnType<typeof setTimeout>;
function parseHttpResponse(raw: string) {
  const sepMatch = raw.match(/\r?\n\r?\n/);

  if (!sepMatch) {
    throw new Error("invalid http response");
  }

  const separatorIndex = sepMatch.index!;
  const separatorLength = sepMatch[0].length;

  const headerText = raw.slice(0, separatorIndex);
  const body = raw.slice(separatorIndex + separatorLength);

  const headers = new Headers();

  for (const line of headerText.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx == -1) continue;

    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();

    headers.append(name, value);
  }

  return new Response(body, {
    headers,
  });
}

export type PlayerSkillData = {
  Skills: {
    Playlist: number;
    Mu: number;
    Sigma: number;
    Tier: number;
    Division: number;
    MMR: number;
    WinStreak: number;
    MatchesPlayed: number;
  }[];
  RewardLevels: {
    SeasonLevel: number;
    SeasonLevelWins: number;
  };
};

export type PlayerProfileResult = {
  PlayerData: {
    PlayerID: string;
    PlayerName: string;
    PresenceState: string;
    PresenceInfo: string;
  }[];
};

export type ClubDetailsResult = {
  ClubDetails: {
    ClubID: number;
    ClubName: string;
    ClubTag: string;
    EquippedTitle: string;
    OwnerPlayerID: string;
    Members: {
      PlayerID: string;
      PlayerName: string;
      EpicPlayerID: string;
      EpicPlayerName: string;
      RoleID: number;
    }[];
  };
};

export class RocketLeague {
  private socket: WebSocket | null;
  private autoDisconnectTimeout: TimeoutId | null;
  private requestId: number;
  private auth: EOSAuth;
  private versioning: VersionConfiguration;

  private handlers: {
    requestId: number;
    handler: (data: any) => void;
  }[];

  constructor(auth: EOSAuth, versioning: VersionConfiguration) {
    this.socket = null;
    this.auth = auth;
    this.versioning = versioning;
    this.autoDisconnectTimeout = null;
    this.handlers = [];
    this.requestId = 1;
  }

  public async wake() {
    if (this.socket === null || this.socket.readyState !== WebSocket.OPEN) {
      await this.activate();
    }
  }

  public async getPlayerSkill(playerId: string) {
    return this.send<PlayerSkillData>(
      "Skills/GetPlayerSkill v1",
      JSON.stringify({
        PlayerID: playerId,
      }),
    );
  }

  public async getPlayerProfile(playerId: string) {
    return this.send<PlayerProfileResult>(
      "Players/GetProfile v1",
      JSON.stringify({
        PlayerIDs: [playerId],
      }),
    );
  }

  public async getPlayerClubDetails(playerId: string) {
    return this.send<ClubDetailsResult>(
      "Clubs/GetPlayerClubDetails v2",
      JSON.stringify({
        PlayerID: playerId,
      }),
    );
  }

  private async send<T>(service: string, body: string) {
    if (this.socket === null || this.socket.readyState !== WebSocket.OPEN) {
      await this.activate();
    }

    this.requestId++;

    const headers = [
      `PsyService: ${service}`,
      `PsyRequestID: PsyNetMessage_X_${this.requestId}`,
      `PsySig: ${generatePsySig(body)}`,
    ].join("\r\n");

    this.socket!.send(`${headers}\r\n\r\n${body}`);
    return new Promise<T | null>((resolve, reject) => {
      this.handlers.push({
        requestId: this.requestId,
        handler: resolve,
      });

      setTimeout(() => reject(), 1000);
    });
  }

  private currentActivationPromise: Promise<void> | null = null;
  private activate() {
    if (this.currentActivationPromise !== null)
      return this.currentActivationPromise;

    this.currentActivationPromise = (async () => {
      const psynet = await loginToPsynet(this.auth, this.versioning);
      const socket = new WebSocket(psynet.PerConURLv2, {
        headers: {
          PsyToken: psynet.PsyToken,
          PsySessionID: psynet.SessionID,
          PsyBuildID: this.versioning.get().buildId,
          PsyEnvironment: "Prod",
        },
      });

      socket.addEventListener("message", (msg) => {
        const resp = parseHttpResponse(msg.data.toString());
        this.resetAutoDisconnectTimer();

        const requestId = Number(resp.headers.get("PsyResponseID")!.slice(16));
        resp.json().then((json: any) => {
          for (const handler of this.handlers) {
            if (handler.requestId === requestId)
              handler.handler(json.Result || null);
          }
          this.handlers = this.handlers.filter(
            (h) => h.requestId !== requestId,
          );
        });
      });

      socket.on("error", (err) => {
        logger.log("RocketLeague.activate", JSON.stringify(err), "error");
      });

      socket.on("close", () => {
        if (this.socket === socket) this.resetAutoDisconnectTimer(false);
      });

      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          socket.off("open", onOpen);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onOpen = () => {
          cleanup();
          this.socket = socket;
          this.resetAutoDisconnectTimer();
          this.requestId = 1;
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
          socket.terminate();
        };
        const onClose = () => onError(new Error("Socket closed before opening"));
        const timer = setTimeout(() => {
          onError(new Error("PsyNet WebSocket handshake timed out"));
        }, 8000);
        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.once("close", onClose);
      });
    })().finally(() => {
      this.currentActivationPromise = null;
    });
    return this.currentActivationPromise;
  }

  private deactivate() {
    this.socket?.close();
    this.socket = null;
  }

  private resetAutoDisconnectTimer(restart = true) {
    if (this.autoDisconnectTimeout) clearTimeout(this.autoDisconnectTimeout);
    if (restart) {
      this.autoDisconnectTimeout = setTimeout(() => {
        this.deactivate();
      }, 5000);
    } else {
      this.autoDisconnectTimeout = null;
    }
  }
}
