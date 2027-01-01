import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import express from "express";

process.env.KUBIC_GAME_TOKEN_SECRET_KEY ??= "test-secret-key-at-least-32-characters-long";

const { default: gameRouter } = await import("./game-routes.js");
const { default: sessionRouter } = await import("./session-routes.js");
const { GameEventService } = await import("../game-event-service.js");
const { sessionManager } = await import("../session-manager.js");
const { gameRegistry } = await import("../game-registry.js");
const { registry } = await import("../../game-module/module-system/index.js");
const { kubicLog } = await import("../../kubic-log.js");
const { TicTacToeGame } = await import("../../client/demos/backend-tic-tac-toe/tic-tac-toe.js");

const GAME_ID = "game-routes-test-game";
const MODULES_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../game-module/modules");

const receivedMoves = [];

class MoveRecordingGame extends TicTacToeGame {
  playTurn(playerId, turnData, metadata) {
    receivedMoves.push(turnData);
    return super.playTurn(playerId, turnData, metadata);
  }
}

let server;
let baseUrl;

before(async () => {
  gameRegistry.register(GAME_ID, () => new MoveRecordingGame());
  await registry.initRegistry(MODULES_PATH, { watch: false });

  const app = express();
  app.use(express.json());
  app.use("/api", sessionRouter);
  app.use("/api", gameRouter);
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
});

const post = async (route, body = {}) => {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

const joinSeat = async (sessionId, participantName) => {
  const { body } = await post(`/session/${sessionId}/join`, { participantName });
  return { participantId: body.participant_id, gameToken: body.game_token };
};

describe("play-turn", () => {
  test("neither the game nor the debug log gets the player's token", async (t) => {
    // Nobody has a socket here, so each broadcast would arm a 30-second cleanup timer
    t.mock.method(GameEventService, "broadcastToSession", () => {});
    const { body: created } = await post(`/session/init/${GAME_ID}`, { forceNew: true });
    const sessionId = created.session_id;
    // The game's inactivity timers and the heartbeat would keep the test process alive
    t.after(() => {
      sessionManager.getSession(sessionId).markEnded();
      sessionManager.removeSession(sessionId);
    });
    const seats = [await joinSeat(sessionId, "Alice"), await joinSeat(sessionId, "Bob")];
    const started = await post(`/game/${sessionId}/start`, seats[0]);
    assert.strictEqual(started.status, 200, JSON.stringify(started.body));

    const log = t.mock.method(console, "log", () => {});
    kubicLog.setMode(true, "trace");
    const turns = [];
    try {
      // Who starts is up to the engine; the other seat is refused
      for (const seat of seats) turns.push(await post(`/game/${sessionId}/play-turn`, { ...seat, xPos: 1, yPos: 1 }));
    } finally {
      kubicLog.setMode(false, "info");
    }
    const loggedText = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    log.mock.restore();

    assert.ok(turns.some(({ status }) => status === 200), JSON.stringify(turns));
    assert.deepStrictEqual(receivedMoves[0], { xPos: 1, yPos: 1 });
    assert.match(loggedText, /Calling playTurn/);
    for (const { gameToken } of seats) assert.ok(!loggedText.includes(gameToken), "a token was logged");
  });
});
