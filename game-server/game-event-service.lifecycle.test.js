import { test, describe, before, after } from "node:test";
import assert from "node:assert";

process.env.KUBIC_GAME_TOKEN_SECRET_KEY ??= "test-secret-key-at-least-32-characters-long";
process.env.KUBIC_HEARTBEAT_TIMEOUT = "60";
process.env.KUBIC_RECONNECTION_WINDOW = "150";
delete process.env.KUBIC_HOLD_SOLO_SESSIONS;

const { startLifecycleServer, wait, waitFor } = await import("./session-lifecycle.test-support.js");

let lifecycle;

before(async () => {
  lifecycle = await startLifecycleServer();
});

after(async () => {
  await lifecycle.stop();
});

/* The client's own beat is every 25 seconds, so it only keeps a seat here by answering */
function answerHeartbeats(socket) {
  socket.on("message", (data) => {
    if (JSON.parse(data.toString()).type === "kubic::heartbeat") socket.send(JSON.stringify({ type: "heartbeat" }));
  });
}

describe("with KUBIC_HOLD_SOLO_SESSIONS off", () => {
  test("a human alone against computers is not held: the session ends as orphaned", async () => {
    const { sessionId, humanIds } = lifecycle.createSession({ humanCount: 1, computerCount: 1 });
    const { socket } = await lifecycle.connectSeat(sessionId, humanIds[0]);
    await lifecycle.dropSocket(socket);

    await waitFor(() => lifecycle.endedSessions.some((ended) => ended.sessionId === sessionId), 400);

    assert.strictEqual(lifecycle.endedSessions.find((ended) => ended.sessionId === sessionId).reason, "orphaned");
  });

  test("a socket reconnect clears disconnected and broadcasts kubic::participantReconnected", async () => {
    // The computer keeps two playable seats connected, so the session survives the drop
    const { sessionId, session, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 1 });
    const stayingHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    const leavingHuman = await lifecycle.connectSeat(sessionId, humanIds[0]);
    await lifecycle.dropSocket(leavingHuman.socket);
    await waitFor(() => session.getParticipantById(humanIds[0]).disconnected);

    await lifecycle.connectSeat(sessionId, humanIds[0]);
    await waitFor(() => stayingHuman.messages.some((message) => message.type === "kubic::participantReconnected"));

    assert.strictEqual(session.getParticipantById(humanIds[0]).disconnected, false);
    assert.strictEqual(session.getParticipantById(humanIds[0]).disconnectedAt, null);
  });

  test("a late close of a seat's older socket leaves the newer socket registered and starts no timers", async () => {
    const { sessionId, session, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 0 });
    const otherHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    const olderSocket = await lifecycle.connectSeat(sessionId, humanIds[0]);
    const newerSocket = await lifecycle.connectSeat(sessionId, humanIds[0]);

    await lifecycle.dropSocket(olderSocket.socket);
    await wait(250);

    assert.strictEqual(session.getParticipantById(humanIds[0]).disconnected, false);
    assert.ok(lifecycle.sessionManager.getSession(sessionId), "session should still exist");
    assert.ok(
      !otherHuman.messages.some((message) => message.type === "kubic::participantDisconnected"),
      "no disconnect should be announced for a seat that still has a socket",
    );
    newerSocket.socket.close(1000);
  });

  test("a seat open in two tabs is still timed out when the older tab keeps heartbeating, then closes", async () => {
    const { sessionId, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 0 });
    const otherHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    const olderTab = await lifecycle.connectSeat(sessionId, humanIds[0]);
    const newerTab = await lifecycle.connectSeat(sessionId, humanIds[0]);

    await lifecycle.dropSocket(newerTab.socket);
    olderTab.socket.send(JSON.stringify({ type: "heartbeat" }));
    await lifecycle.dropSocket(olderTab.socket);

    await waitFor(() => otherHuman.messages.some((message) => message.type === "kubic::participantDisconnected"), 400);
  });

  test("a player who closes the newer of two tabs keeps the seat through the older one", async () => {
    const { sessionId, session, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 0 });
    const otherHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    const olderTab = await lifecycle.connectSeat(sessionId, humanIds[0]);
    const newerTab = await lifecycle.connectSeat(sessionId, humanIds[0]);

    answerHeartbeats(olderTab.socket);
    await lifecycle.dropSocket(newerTab.socket);
    await wait(250);

    assert.ok(lifecycle.sessionManager.getSession(sessionId), "session should still exist");
    assert.strictEqual(session.getParticipantById(humanIds[0]).disconnected, false);
    assert.ok(!otherHuman.messages.some((message) => message.type === "kubic::participantDisconnected"));
  });

  test("an older tab that stays silent does not keep the seat", async () => {
    const { sessionId, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 0 });
    const otherHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    await lifecycle.connectSeat(sessionId, humanIds[0]);
    const newerTab = await lifecycle.connectSeat(sessionId, humanIds[0]);

    await lifecycle.dropSocket(newerTab.socket);

    await waitFor(() => otherHuman.messages.some((message) => message.type === "kubic::participantDisconnected"), 400);
  });

  test("a finished game refuses sockets once its players are gone and it is being removed", async () => {
    const { sessionId, session, humanIds } = lifecycle.createSession({ humanCount: 1, computerCount: 1, isGameActive: false });
    const { socket } = await lifecycle.connectSeat(sessionId, humanIds[0]);
    session.markEnded("game_won");
    await lifecycle.dropSocket(socket);
    await waitFor(() => session.getParticipantById(humanIds[0]).disconnected);

    const refusal = await lifecycle.connectSeatExpectingRefusal(sessionId, humanIds[0]);

    assert.deepStrictEqual(refusal, { code: 4401, reason: "Game session has ended" });
    assert.strictEqual(lifecycle.endedSessions.filter((ended) => ended.sessionId === sessionId).length, 1);
  });

  test("the reconnection window removes the participant instead of throwing on the string id", async () => {
    const { sessionId, session, humanIds } = lifecycle.createSession({ humanCount: 2, computerCount: 1 });
    const stayingHuman = await lifecycle.connectSeat(sessionId, humanIds[1]);
    const leavingHuman = await lifecycle.connectSeat(sessionId, humanIds[0]);
    await lifecycle.dropSocket(leavingHuman.socket);

    await waitFor(() => stayingHuman.messages.some((message) => message.type === "kubic::participantRemoved"));

    assert.strictEqual(session.getParticipantById(humanIds[0]), null);
  });
});
