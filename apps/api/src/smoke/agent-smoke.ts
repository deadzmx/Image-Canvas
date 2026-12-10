import { mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { strToU8, zipSync } from "fflate";
import WebSocket, { type RawData } from "ws";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const dataDir = resolve(repoRoot, ".codex-temp", `agent-smoke-${process.pid}-${Date.now()}`);
process.env.DATA_DIR = dataDir;
process.env.SQLITE_JOURNAL_MODE = "DELETE";
process.env.SQLITE_LOCKING_MODE = "EXCLUSIVE";

mkdirSync(dataDir, { recursive: true });

async function main(): Promise<void> {
  try {
    const [{ app, agentWebSocketServer }, { closeDatabase }, agentSession, agentConversationStore, agentSkillStore] = await Promise.all([
      import("../index.js"),
      import("../infrastructure/database.js"),
      import("../domain/agent/websocket-session.js"),
      import("../domain/agent/conversation-store.js"),
      import("../domain/agent/skill-store.js")
    ]);
    const { closeAllAgentSessions, resolveImplicitAgentContextReferences } = agentSession;
    const { getAgentConversationContext, saveAgentConversationContext } = agentConversationStore;
    const { resolveAvailablePlanningSkillLoadout } = agentSkillStore;

    let server: ReturnType<typeof serve> | undefined;
    const port = await new Promise<number>((resolvePort) => {
      server = serve(
        {
          fetch: app.fetch,
          hostname: "127.0.0.1",
          port: 0,
          websocket: { server: agentWebSocketServer }
        },
        (info) => {
          resolvePort(info.port);
        }
      );
    });

    try {
      smokeImplicitContextResolution(resolveImplicitAgentContextReferences);
      await smokeAgentWebSocket(port);
      await smokeAgentConversations(app, port, { getAgentConversationContext, saveAgentConversationContext });
      await smokeAgentConfig(app);
      await smokeAgentPlanExecution(port);
      await smokeAgentSkills(app, { resolveAvailablePlanningSkillLoadout });
    } finally {
      closeAllAgentSessions("agent_smoke_shutdown");
      agentWebSocketServer.close();
      await new Promise<void>((resolveClose) => {
        server?.close(() => resolveClose());
      });
      closeDatabase();
    }

    console.log("agent smoke checks passed");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function smokeAgentWebSocket(port: number): Promise<void> {
  const probe = await openWebSocketProbe(`ws://127.0.0.1:${port}/api/agent/ws`);
  try {
    const connected = await probe.next();
    expectEventType(connected, "connected");
    expect(typeof connected.connectionId === "string" && connected.connectionId.length > 0, "connected includes connectionId");
    const connectionId = String(connected.connectionId);

    probe.socket.send(JSON.stringify({ type: "ping", requestId: "ping-1" }));
    const pong = await probe.next();
    expectEventType(pong, "pong");
    expect(pong.requestId === "ping-1", "pong preserves requestId");

    probe.socket.send("{\"type\":");
    const jsonError = await probe.next();
    expectEventType(jsonError, "error");
    expect(jsonError.code === "invalid_json", "malformed WebSocket JSON returns invalid_json");

    probe.socket.send(JSON.stringify({ type: "ping", requestId: "ping-2" }));
    const pongAfterError = await probe.next();
    expectEventType(pongAfterError, "pong");
    expect(pongAfterError.requestId === "ping-2", "socket remains open after malformed JSON");

    const invalidMessages: unknown[] = [
      { type: "user_message", requestId: "invalid-text" },
      { type: "user_message", requestId: "invalid-text", text: "   " },
      { type: "user_message", requestId: "invalid-text", text: 42 },
      { type: "user_message", requestId: "invalid-refs", text: "edit this", selectedReferences: "asset-1" },
      { type: "user_message", requestId: "invalid-refs", text: "edit this", selectedReferences: [{ id: "ref-1" }] },
      { type: "user_message", requestId: "invalid-refs", text: "edit this", selectedReferences: [{ assetId: 7 }] },
      { type: "execute_plan", requestId: "invalid-refs", planId: "plan-1", selectedReferences: [null] }
    ];
    for (const invalidMessage of invalidMessages) {
      probe.socket.send(JSON.stringify(invalidMessage));
      const invalid = await probe.next();
      expectEventType(invalid, "error");
      expect(invalid.code === "invalid_agent_message", "malformed client payload returns invalid_agent_message");
      expect(invalid.recoverable === true, "malformed client payload error is recoverable");
    }

    probe.socket.send(JSON.stringify({ type: "ping", requestId: "ping-3" }));
    const pongAfterInvalid = await probe.next();
    expectEventType(pongAfterInvalid, "pong");
    expect(pongAfterInvalid.requestId === "ping-3", "socket remains interactive after malformed client payloads");

    probe.socket.send(JSON.stringify({ type: "user_message", requestId: "work-1", text: "make an image" }));
    const missingConfig = await probe.next();
    expectEventType(missingConfig, "error");
    expect(missingConfig.code === "missing_agent_config", "missing config returns user-facing error");

    probe.socket.send(JSON.stringify({ type: "cancel_run", requestId: "cancel-1", runId: "run-a" }));
    const firstCancel = await probe.next();
    expectEventType(firstCancel, "run_cancelled");
    expect(firstCancel.runId === "run-a", "cancel event includes requested runId");
    expect(firstCancel.alreadyCancelled === true, "cancel with no active run is idempotent");

    probe.socket.send(JSON.stringify({ type: "cancel_run", requestId: "cancel-2", runId: "run-a" }));
    const secondCancel = await probe.next();
    expectEventType(secondCancel, "run_cancelled");
    expect(secondCancel.alreadyCancelled === true, "repeated cancel remains idempotent");

    const resumedProbe = await openWebSocketProbe(
      `ws://127.0.0.1:${port}/api/agent/ws?connectionId=${encodeURIComponent(connectionId)}`
    );
    try {
      const resumedConnected = await resumedProbe.next();
      expectEventType(resumedConnected, "connected");
      expect(resumedConnected.connectionId === connectionId, "reconnect resumes the same Agent session");

      resumedProbe.socket.send(JSON.stringify({ type: "ping", requestId: "ping-resumed" }));
      const resumedPong = await resumedProbe.next();
      expectEventType(resumedPong, "pong");
      expect(resumedPong.requestId === "ping-resumed", "resumed socket remains interactive");
    } finally {
      resumedProbe.close();
    }
  } finally {
    probe.close();
  }
}

function smokeImplicitContextResolution(
  resolveImplicitAgentContextReferences: typeof import("../domain/agent/websocket-session.js").resolveImplicitAgentContextReferences
): void {
  const previousOutputs = Array.from({ length: 10 }, (_, index) => ({
    index: index + 1,
    assetId: `asset-output-${index + 1}`,
    label: `output-${index + 1}.png`,
    width: 1024,
    height: 1024,
    mimeType: "image/png"
  }));

  const third = resolveImplicitAgentContextReferences({
    userText: "Adjust image 3 text size.",
    previousOutputs
  });
  expect(third.ok, "image-number follow-up resolves");
  expect(third.resolvedOutputs.length === 1, "image-number follow-up resolves one output");
  expect(third.resolvedOutputs[0]?.assetId === "asset-output-3", "image-number follow-up uses the third output");

  const tenth = resolveImplicitAgentContextReferences({
    userText: "\u8c03\u6574\u7b2c\u5341\u5f20\u56fe\u7684\u6587\u5b57\u5927\u5c0f",
    previousOutputs
  });
  expect(tenth.ok, "Chinese ordinal follow-up resolves");
  expect(tenth.resolvedOutputs[0]?.assetId === "asset-output-10", "Chinese ordinal follows the tenth output");

  const all = resolveImplicitAgentContextReferences({
    userText: "Edit all previous outputs and make the title larger.",
    previousOutputs
  });
  expect(all.ok, "all-output follow-up resolves");
  expect(all.resolvedOutputs.length === 10, "all-output follow-up resolves every output");

  const outOfRange = resolveImplicitAgentContextReferences({
    userText: "Adjust output 11 text size.",
    previousOutputs
  });
  expect(!outOfRange.ok, "out-of-range output asks for user input");
  expect(outOfRange.code === "agent_context_reference_out_of_range", "out-of-range output uses stable code");

  const ambiguous = resolveImplicitAgentContextReferences({
    userText: "Make this image text bigger.",
    previousOutputs
  });
  expect(!ambiguous.ok, "ambiguous multi-output follow-up asks for clarification");
  expect(ambiguous.code === "agent_context_reference_ambiguous", "ambiguous output uses stable code");

  const freshRequest = resolveImplicitAgentContextReferences({
    userText: "Generate two new food images.",
    previousOutputs
  });
  expect(freshRequest.ok, "fresh generation request does not fail implicit context");
  expect(freshRequest.resolvedOutputs.length === 0, "fresh generation request does not attach previous outputs");

  smokeImplicitContextStandaloneRequests(resolveImplicitAgentContextReferences);
}

function smokeImplicitContextStandaloneRequests(
  resolveImplicitAgentContextReferences: typeof import("../domain/agent/websocket-session.js").resolveImplicitAgentContextReferences
): void {
  const outputsFor = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      index: index + 1,
      assetId: `asset-standalone-${index + 1}`,
      label: `standalone-${index + 1}.png`
    }));
  const standaloneRequests = [
    "Generate a poster image with a bold title",
    "A birthday poster with a red balloon",
    "Create 4 images of birthday posters with bold titles",
    "\u751f\u6210\u4e00\u5f20\u6d77\u62a5\uff0c\u56fe\u4e0a\u52a0\u6807\u9898\u548c\u6587\u6848\u3002",
    "\u751f\u6210\u4e00\u5f20\u6d77\u62a5\uff0c\u8fd9\u5f20\u6d77\u62a5\u8981\u6709\u6807\u9898"
  ];
  for (const count of [2, 1]) {
    for (const userText of standaloneRequests) {
      const result = resolveImplicitAgentContextReferences({ userText, previousOutputs: outputsFor(count) });
      expect(result.ok, `standalone request stays valid with ${count} previous output(s): ${userText}`);
      expect(
        result.selectedReferences.length === 0 && result.resolvedOutputs.length === 0,
        `standalone request does not attach previous outputs with ${count} previous output(s): ${userText}`
      );
    }
  }

  const lastOutput = resolveImplicitAgentContextReferences({
    userText: "Edit the last image",
    previousOutputs: outputsFor(3)
  });
  expect(lastOutput.ok, "last-image follow-up resolves");
  expect(lastOutput.resolvedOutputs.length === 1 && lastOutput.resolvedOutputs[0]?.index === 3, "last-image follow-up uses the newest output");

  const secondOutput = resolveImplicitAgentContextReferences({
    userText: "\u628a\u7b2c 2 \u5f20\u8c03\u4eae\u4e00\u70b9",
    previousOutputs: outputsFor(3)
  });
  expect(secondOutput.ok, "numbered Chinese follow-up resolves without an edit verb");
  expect(secondOutput.resolvedOutputs.length === 1 && secondOutput.resolvedOutputs[0]?.index === 2, "numbered Chinese follow-up uses the second output");

  // "第N" without an output unit is a version or step number, not a reference to a previous output.
  const versionNumber = resolveImplicitAgentContextReferences({
    userText: "\u8c03\u6574\u7b2c2\u7248\u7684\u914d\u8272",
    previousOutputs: outputsFor(3)
  });
  expect(versionNumber.ok && versionNumber.resolvedOutputs.length === 0, "version numbers are not treated as output references");

  const titleEdit = resolveImplicitAgentContextReferences({
    userText: "Replace the title text on this image",
    previousOutputs: outputsFor(1)
  });
  expect(titleEdit.ok, "title text edit on a single previous output resolves");
  expect(titleEdit.resolvedOutputs.length === 1, "title text edit attaches the previous output");

  // "overall" must not match the all-outputs target. The request still names an explicit
  // reference ("this image"), so it follows the same single-output / ambiguous path as
  // "Make this image text bigger" instead of attaching every previous output.
  const overallTone = resolveImplicitAgentContextReferences({
    userText: "Adjust the overall tone of this image",
    previousOutputs: outputsFor(3)
  });
  expect(!overallTone.ok && overallTone.code === "agent_context_reference_ambiguous", "overall no longer matches the all-outputs target");
  const overallToneSingle = resolveImplicitAgentContextReferences({
    userText: "Adjust the overall tone of this image",
    previousOutputs: outputsFor(1)
  });
  expect(overallToneSingle.ok && overallToneSingle.resolvedOutputs.length === 1, "single previous output resolves the explicit this-image reference");

  const malformed = resolveImplicitAgentContextReferences({ previousOutputs: outputsFor(2) } as never);
  expect(malformed.ok && malformed.resolvedOutputs.length === 0, "missing user text does not throw");
}

async function smokeAgentConversations(
  app: RequestApp,
  port: number,
  store: {
    getAgentConversationContext: typeof import("../domain/agent/conversation-store.js").getAgentConversationContext;
    saveAgentConversationContext: typeof import("../domain/agent/conversation-store.js").saveAgentConversationContext;
  }
): Promise<void> {
  const timestamp = new Date().toISOString();
  const save = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke", {
    method: "PUT",
    body: {
      title: "Saved Agent smoke",
      messages: [
        {
          id: "agent-message-smoke-user",
          role: "user",
          content: "Generate a poster",
          timestamp,
          plan: {
            id: "data-url-probe",
            dataUrl: "data:image/png;base64,AAAA"
          }
        },
        {
          id: "agent-message-smoke-assistant",
          role: "assistant",
          content: "Plan ready",
          timestamp,
          previews: [
            {
              id: "preview-smoke",
              assetId: "asset-smoke",
              jobId: "job-smoke",
              outputId: "output-smoke",
              url: "/api/assets/asset-smoke/preview?width=256"
            }
          ]
        }
      ]
    }
  });
  expect(save.response.status === 200, "Agent conversation save returns 200");
  expect(isRecord(save.body.conversation), "Agent conversation save returns conversation");
  expect(!JSON.stringify(save.body).includes("data:image"), "Agent conversation save strips dataUrl");

  const list = await requestJson(app, "/api/agent-conversations");
  expect(list.response.status === 200, "Agent conversation list returns 200");
  expect(Array.isArray(list.body.conversations), "Agent conversation list includes conversations");
  expect(
    list.body.conversations.some((conversation) => isRecord(conversation) && conversation.id === "agent-conversation-smoke"),
    "Agent conversation list includes saved conversation"
  );
  expect(list.body.hasMore === false, "Agent conversation list exposes hasMore");
  expect(list.body.nextCursor === null, "Agent conversation list exposes a null cursor for one page");

  const detail = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke");
  expect(detail.response.status === 200, "Agent conversation detail returns 200");
  expect(detail.body.id === "agent-conversation-smoke", "Agent conversation detail returns requested id");
  expect(Array.isArray(detail.body.messages), "Agent conversation detail includes messages");
  expect(!JSON.stringify(detail.body).includes("data:image"), "Agent conversation detail does not expose dataUrl");
  expect(typeof detail.body.revision === "number" && detail.body.revision === 1, "Agent conversation starts at revision 1");

  const firstRevisionMessages = Array.isArray(detail.body.messages) ? detail.body.messages : [];
  const staleSave = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke", {
    method: "PUT",
    body: {
      messages: firstRevisionMessages,
      expectedRevision: 0
    }
  });
  expect(staleSave.response.status === 409, "stale Agent conversation revision returns 409");
  expect(
    isRecord(staleSave.body.error) && staleSave.body.error.code === "agent_conversation_conflict",
    "stale Agent conversation revision keeps a stable conflict code"
  );

  const nextRevisionSave = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke", {
    method: "PUT",
    body: {
      title: "Saved Agent smoke v2",
      messages: firstRevisionMessages,
      expectedRevision: 1
    }
  });
  expect(nextRevisionSave.response.status === 200, "matching Agent conversation revision saves");
  expect(
    isRecord(nextRevisionSave.body.conversation) &&
      typeof nextRevisionSave.body.conversation.revision === "number" &&
      nextRevisionSave.body.conversation.revision === 2,
    "Agent conversation revision increments after a transcript save"
  );

  store.saveAgentConversationContext("agent-conversation-smoke", {
    previousUserText: "Context write after transcript save",
    previousOutputs: []
  });
  const afterContextSave = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke");
  expect(afterContextSave.response.status === 200, "Agent conversation can be read after a context-only save");
  expect(
    isRecord(afterContextSave.body) && afterContextSave.body.revision === 2,
    "context-only saves do not bump the transcript revision"
  );

  const transcriptAfterContext = await requestJson(app, "/api/agent-conversations/agent-conversation-smoke", {
    method: "PUT",
    body: {
      title: "Saved Agent smoke v3",
      messages: firstRevisionMessages,
      expectedRevision: 2
    }
  });
  expect(transcriptAfterContext.response.status === 200, "transcript save after a context write returns 200");
  expect(
    store.getAgentConversationContext("agent-conversation-smoke")?.previousUserText === "Context write after transcript save",
    "transcript saves do not overwrite the newer Agent context"
  );

  const truncated = await requestJson(app, "/api/agent-conversations/agent-conversation-truncate-smoke", {
    method: "PUT",
    body: {
      messages: Array.from({ length: 250 }, (_, index) => ({
        id: `agent-message-truncate-${index}`,
        role: "user",
        content: `Message ${index}`,
        timestamp
      })),
      trace: Array.from({ length: 1005 }, (_, index) => ({
        id: `agent-trace-truncate-${index}`,
        timestamp,
        direction: "server",
        phase: "planning",
        eventType: "smoke.trace",
        label: `Trace ${index}`
      }))
    }
  });
  expect(truncated.response.status === 200, "oversized Agent conversation save returns 200");
  const truncatedConversation = isRecord(truncated.body.conversation) ? truncated.body.conversation : {};
  const truncatedMessages = Array.isArray(truncatedConversation.messages) ? truncatedConversation.messages : [];
  expect(truncatedMessages.length === 200, "oversized Agent conversation keeps 200 messages");
  expect(
    truncatedMessages[0]?.id === "agent-message-truncate-50" && truncatedMessages[199]?.id === "agent-message-truncate-249",
    "oversized Agent conversation keeps the newest messages"
  );
  const truncatedTrace = Array.isArray(truncatedConversation.trace) ? truncatedConversation.trace : [];
  expect(truncatedTrace.length === 1000, "oversized Agent conversation keeps 1000 trace entries");
  expect(
    truncatedTrace[0]?.id === "agent-trace-truncate-5" && truncatedTrace[999]?.id === "agent-trace-truncate-1004",
    "oversized Agent conversation keeps the newest trace entries"
  );

  store.saveAgentConversationContext("agent-conversation-context-smoke", {
    previousUserText: "Make the previous image warmer.",
    pendingUserText: "在原图上加一行标题。",
    previousPlan: {
      schemaVersion: 1,
      id: "context-plan-smoke",
      title: "Context plan smoke",
      status: "awaiting_confirmation",
      defaults: {
        size: {
          width: 1024,
          height: 1024
        },
        quality: "auto",
        outputFormat: "png"
      },
      jobs: [],
      edges: [],
      createdBy: "agent",
      createdAt: timestamp,
      updatedAt: timestamp,
      dataUrl: "data:image/png;base64,BBBB"
    },
    previousOutputs: [
      {
        index: 1,
        assetId: "asset-output-1",
        label: "output-1.png",
        width: 1024,
        height: 1024,
        mimeType: "image/png"
      }
    ]
  } as Parameters<typeof store.saveAgentConversationContext>[1]);
  const context = store.getAgentConversationContext("agent-conversation-context-smoke");
  expect(context?.previousUserText === "Make the previous image warmer.", "Agent conversation context readback keeps user text");
  expect(context?.pendingUserText === "在原图上加一行标题。", "Agent conversation context readback keeps pending user text");
  expect(context.previousOutputs[0]?.assetId === "asset-output-1", "Agent conversation context readback keeps output reference");
  expect(!JSON.stringify(context).includes("data:image"), "Agent conversation context strips dataUrl");

  const probe = await openWebSocketProbe(
    `ws://127.0.0.1:${port}/api/agent/ws?conversationId=${encodeURIComponent("agent-conversation-context-smoke")}`
  );
  try {
    const connected = await probe.next();
    expectEventType(connected, "connected");
    expect(connected.conversationId === "agent-conversation-context-smoke", "WebSocket connected event includes conversationId");
    expect(connected.restoredContext === true, "WebSocket restores Agent conversation context");
  } finally {
    probe.close();
  }

  // Zero-message context rows are newer than the transcripts here. Pagination must not stop
  // after filling the first page inside a batch that also contains older messages.
  const pagePrefix = "agent-conversation-page-smoke-";
  const expectedPageIds = new Set(Array.from({ length: 25 }, (_, index) => `${pagePrefix}${index}`));
  for (let index = 0; index < 25; index += 1) {
    const pageSave = await requestJson(app, `/api/agent-conversations/${pagePrefix}${index}`, {
      method: "PUT",
      body: {
        title: `Pagination conversation ${index}`,
        messages: [
          {
            id: `agent-message-page-${index}`,
            role: "user",
            content: `Pagination prompt ${index}`,
            timestamp
          }
        ]
      }
    });
    expect(pageSave.response.status === 200, "pagination fixture conversation saves");
  }
  for (let index = 0; index < 6; index += 1) {
    store.saveAgentConversationContext(`agent-conversation-empty-page-${index}`, {
      previousUserText: `Empty context ${index}`,
      previousOutputs: []
    });
  }

  const collectedPageIds = new Set<string>();
  let pageCursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const query = pageCursor
      ? `/api/agent-conversations?limit=20&cursor=${encodeURIComponent(pageCursor)}`
      : "/api/agent-conversations?limit=20";
    const pageResponse = await requestJson(app, query);
    expect(pageResponse.response.status === 200, "paginated Agent conversation page returns 200");
    const pageConversations = Array.isArray(pageResponse.body.conversations) ? pageResponse.body.conversations : [];
    for (const conversation of pageConversations) {
      if (
        isRecord(conversation) &&
        typeof conversation.id === "string" &&
        conversation.id.startsWith(pagePrefix)
      ) {
        collectedPageIds.add(conversation.id);
      }
    }

    const nextCursor = typeof pageResponse.body.nextCursor === "string" ? pageResponse.body.nextCursor : undefined;
    if (pageResponse.body.hasMore !== true || !nextCursor) {
      break;
    }
    pageCursor = nextCursor;
  }

  expect(
    collectedPageIds.size === expectedPageIds.size &&
      [...expectedPageIds].every((id) => collectedPageIds.has(id)),
    "Agent conversation pagination reaches every transcript past newer context-only rows"
  );
}

// Runs after smokeAgentConfig so the Agent LLM gate is open. The plan below can never generate
// an image: its only reference points at an asset that does not exist, so the job fails while
// resolving references, before any provider request.
async function smokeAgentPlanExecution(port: number): Promise<void> {
  const probe = await openWebSocketProbe(`ws://127.0.0.1:${port}/api/agent/ws`);
  const collectUntilRunDone = async (): Promise<Record<string, unknown>[]> => {
    const events: Record<string, unknown>[] = [];
    for (;;) {
      const event = await probe.next();
      events.push(event);
      if (event.type === "run_done") {
        return events;
      }
    }
  };

  try {
    const connected = await probe.next();
    expectEventType(connected, "connected");

    const timestamp = new Date().toISOString();
    const plan = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      schemaVersion: 1,
      id: "plan-ws-smoke",
      title: "WebSocket plan smoke",
      status: "awaiting_confirmation",
      defaults: {
        size: { width: 1024, height: 1024 },
        quality: "auto",
        outputFormat: "png"
      },
      jobs: [
        {
          id: "final_image",
          role: "final_image",
          prompt: "Create one polished image.",
          count: 1,
          references: [],
          status: "queued",
          outputs: [],
          visible: true
        }
      ],
      edges: [],
      createdBy: "agent",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...overrides
    });
    const invalidPlans: Array<[string, Record<string, unknown>]> = [
      ["empty jobs", plan({ jobs: [] })],
      [
        "duplicate job ids",
        plan({
          jobs: [...(plan({}).jobs as unknown[]), ...(plan({}).jobs as unknown[])]
        })
      ],
      [
        "edge to an unknown job",
        plan({
          edges: [{ fromJobId: "final_image", toJobId: "missing_job" }]
        })
      ],
      [
        "generated output from an unknown job",
        plan({
          jobs: [
            {
              ...((plan({}).jobs as Array<Record<string, unknown>>)[0] ?? {}),
              references: [{ kind: "generated_output", usage: "style", jobId: "missing_job" }]
            }
          ]
        })
      ]
    ];
    for (const [label, invalidPlan] of invalidPlans) {
      probe.socket.send(JSON.stringify({ type: "execute_plan", requestId: `exec-${label}`, planId: invalidPlan.id, plan: invalidPlan }));
      const error = await probe.next();
      expectEventType(error, "error");
      expect(error.code === "invalid_agent_plan", `invalid plan (${label}) is rejected before execution`);
      expect(error.recoverable === true, `invalid plan (${label}) error is recoverable`);
    }

    probe.socket.send(JSON.stringify({ type: "retry_failed", requestId: "exec-unknown", planId: "plan-never-created" }));
    const unknownPlan = await probe.next();
    expectEventType(unknownPlan, "error");
    expect(unknownPlan.code === "unknown_agent_plan", "unknown plan id keeps the unknown_agent_plan code");

    const unexecutablePlan = plan({
      jobs: [
        {
          ...((plan({}).jobs as Array<Record<string, unknown>>)[0] ?? {}),
          references: [{ kind: "selected_canvas_image", usage: "scene", assetId: "asset-missing-for-smoke" }]
        }
      ]
    });
    probe.socket.send(
      JSON.stringify({ type: "execute_plan", requestId: "exec-unavailable-reference", runId: "run-unavailable-reference", planId: unexecutablePlan.id, plan: unexecutablePlan })
    );
    const events = await collectUntilRunDone();
    const runDone = events[events.length - 1];
    expectEventType(runDone, "run_done");
    expect(runDone.status !== "succeeded", "a plan whose job cannot resolve its references never reports success");
    expect(!events.some((event) => event.type === "asset_preview"), "the failed job produces no asset preview");
    const lastPlanUpdate = [...events].reverse().find((event) => event.type === "plan_updated");
    const finalJobs = isRecord(lastPlanUpdate) && isRecord(lastPlanUpdate.plan) && Array.isArray(lastPlanUpdate.plan.jobs) ? lastPlanUpdate.plan.jobs : [];
    expect(finalJobs.length === 1 && isRecord(finalJobs[0]) && finalJobs[0].status !== "succeeded", "the final plan snapshot does not mark the job as succeeded");

    probe.socket.send(JSON.stringify({ type: "ping", requestId: "ping-after-run" }));
    const pong = await probe.next();
    expectEventType(pong, "pong");
    expect(pong.runId === undefined, "the finished run no longer occupies the connection");
  } finally {
    probe.close();
  }
}

interface RequestApp {
  request(input: string | Request, init?: RequestInit): Response | Promise<Response>;
}

interface SecretView {
  hasSecret: boolean;
  value?: string;
}

async function smokeAgentConfig(app: RequestApp): Promise<void> {
  const initial = await requestJson(app, "/api/agent-config");
  expect(initial.response.status === 200, "initial config GET returns 200");
  expectEventShape(initial.body, "initial config body");
  expect(initial.body.configured === false, "initial config is not usable");
  expect(expectSecretView(initial.body.apiKey, "initial config API key").hasSecret === false, "initial config has no API key");
  expect(initial.body.supportsVision === false, "initial supportsVision defaults to false");

  const missingKey = await requestJson(app, "/api/agent-config", {
    method: "PUT",
    body: {
      baseUrl: "",
      model: "gpt-4.1-mini",
      timeoutMs: 12000,
      supportsVision: false
    }
  });
  expect(missingKey.response.status === 400, "saving without an API key is rejected");

  const invalidTimeout = await requestJson(app, "/api/agent-config", {
    method: "PUT",
    body: {
      apiKey: "sk-test-agent-secret",
      baseUrl: "",
      model: "gpt-4.1-mini",
      timeoutMs: 0,
      supportsVision: false
    }
  });
  expect(invalidTimeout.response.status === 400, "non-positive timeout is rejected");

  const saved = await requestJson(app, "/api/agent-config", {
    method: "PUT",
    body: {
      apiKey: "  sk-test-agent-secret  ",
      baseUrl: "  https://agent.example.test/v1  ",
      model: "  gpt-4.1-mini  ",
      timeoutMs: 12345,
      supportsVision: true
    }
  });
  expect(saved.response.status === 200, "valid config save returns 200");
  expectEventShape(saved.body, "saved config body");
  expect(saved.body.configured === true, "saved config is usable");
  expect(saved.body.baseUrl === "https://agent.example.test/v1", "base URL is trimmed");
  expect(saved.body.model === "gpt-4.1-mini", "model is trimmed");
  expect(saved.body.timeoutMs === 12345, "timeout is persisted");
  expect(saved.body.supportsVision === true, "supportsVision is persisted");
  const savedSecret = expectSecretView(saved.body.apiKey, "saved config API key");
  expect(savedSecret.hasSecret === true, "saved key is masked");
  expect(!JSON.stringify(saved.body).includes("sk-test-agent-secret"), "saved readback does not expose API key");

  const preserved = await requestJson(app, "/api/agent-config", {
    method: "PUT",
    body: {
      apiKey: "",
      preserveApiKey: true,
      baseUrl: "  https://agent-2.example.test/v1  ",
      model: "  gpt-4.1  ",
      timeoutMs: 23456,
      supportsVision: false
    }
  });
  expect(preserved.response.status === 200, "preserved API key save returns 200");
  expectEventShape(preserved.body, "preserved config body");
  const preservedSecret = expectSecretView(preserved.body.apiKey, "preserved config API key");
  expect(preservedSecret.hasSecret === true, "preserved config keeps API key");
  expect(preservedSecret.value === savedSecret.value, "preserved config keeps same masked key");
  expect(preserved.body.baseUrl === "https://agent-2.example.test/v1", "preserved save updates base URL");
  expect(preserved.body.model === "gpt-4.1", "preserved save updates model");
  expect(preserved.body.supportsVision === false, "preserved save updates supportsVision");
}

async function smokeAgentSkills(
  app: RequestApp,
  skillStore: {
    resolveAvailablePlanningSkillLoadout: typeof import("../domain/agent/skill-store.js").resolveAvailablePlanningSkillLoadout;
  }
): Promise<void> {
  const list = await requestJson(app, "/api/agent-skills");
  expect(list.response.status === 200, "Agent skill list returns 200");
  expect(Array.isArray(list.body.skills), "Agent skill list returns skills");
  const skills = list.body.skills.filter(isRecord);
  const core = skills.find((skill) => skill.slug === "canvas-image-planning");
  const ecommerce = skills.find((skill) => skill.slug === "ecommerce-visual-copywriting");
  expect(isRecord(core), "Agent skill list includes canvas planning skill");
  expect(core.required === true && core.enabled === true, "core Agent skill is required and enabled");
  expect(isRecord(ecommerce), "Agent skill list includes ecommerce skill");
  expect(ecommerce.enabled === true && ecommerce.triggerMode === "auto", "ecommerce Agent skill is enabled auto");

  const coreDetail = await requestJson(app, `/api/agent-skills/${String(core.id)}`);
  expect(coreDetail.response.status === 200, "Agent skill detail returns 200");
  expect(isRecord(coreDetail.body.skill) && Array.isArray(coreDetail.body.skill.files), "Agent skill detail includes files");

  const ecommerceDetail = await requestJson(app, `/api/agent-skills/${String(ecommerce.id)}`);
  expect(ecommerceDetail.response.status === 200, "ecommerce Agent skill detail returns 200");
  const ecommerceSkillMarkdown = isRecord(ecommerceDetail.body.skill) && Array.isArray(ecommerceDetail.body.skill.files)
    ? ecommerceDetail.body.skill.files.find((file) => isRecord(file) && file.path === "SKILL.md")
    : undefined;
  expect(
    isRecord(ecommerceSkillMarkdown) &&
      typeof ecommerceSkillMarkdown.content === "string" &&
      ecommerceSkillMarkdown.content.startsWith("---\n"),
    "ecommerce Agent skill SKILL.md starts with parseable frontmatter"
  );

  const disableCore = await requestJson(app, `/api/agent-skills/${String(core.id)}`, {
    method: "PUT",
    body: {
      name: core.name,
      enabled: false
    }
  });
  expect(disableCore.response.status === 400, "required Agent skill cannot be disabled");
  expect(isRecord(disableCore.body.error) && disableCore.body.error.code === "agent_skill_required", "core disable uses stable code");

  const disableEcommerce = await requestJson(app, `/api/agent-skills/${String(ecommerce.id)}`, {
    method: "PUT",
    body: {
      name: ecommerce.name,
      enabled: false
    }
  });
  expect(disableEcommerce.response.status === 200, "ecommerce Agent skill can be disabled");
  expect(isRecord(disableEcommerce.body.skill) && disableEcommerce.body.skill.enabled === false, "ecommerce disable persists");

  const custom = await requestJson(app, "/api/agent-skills", {
    method: "POST",
    body: {
      slug: "smoke-brand-voice",
      name: "Smoke Brand Voice",
      description: "Smoke test custom skill.",
      enabled: true,
      triggerMode: "auto",
      triggerKeywords: ["brand-voice"],
      files: [
        {
          path: "SKILL.md",
          content: "---\nname: smoke-brand-voice\ndescription: Smoke test custom skill.\n---\n# Smoke Brand Voice"
        }
      ]
    }
  });
  expect(custom.response.status === 201, "custom Agent skill create returns 201");
  expect(isRecord(custom.body.skill) && custom.body.skill.slug === "smoke-brand-voice", "custom Agent skill slug persists");

  const customId = String(custom.body.skill.id);
  const edited = await requestJson(app, `/api/agent-skills/${customId}`, {
    method: "PUT",
    body: {
      name: "Smoke Brand Voice Edited",
      description: "Edited custom skill.",
      enabled: true,
      triggerMode: "auto",
      triggerKeywords: ["brand-voice", "catalog"],
      files: [
        {
          path: "SKILL.md",
          content: "---\nname: smoke-brand-voice\ndescription: Edited custom skill.\n---\n# Edited Brand Voice"
        },
        {
          path: "references/tone.md",
          content: "# Tone\nPlain and precise."
        }
      ]
    }
  });
  expect(edited.response.status === 200, "custom Agent skill edit returns 200");
  expect(isRecord(edited.body.skill) && edited.body.skill.fileCount === 2, "custom Agent skill file edit persists");

  const styleSkillDescription =
    "Extract reusable style prompts when the user asks to analyze style, reverse-engineer prompts, create prompt templates, or transfer an image aesthetic.";
  const styleSkill = await requestJson(app, "/api/agent-skills", {
    method: "POST",
    body: {
      slug: "image-style-prompt-extractor",
      name: "image-style-prompt-extractor",
      description: styleSkillDescription,
      enabled: true,
      triggerMode: "auto",
      triggerKeywords: [],
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: image-style-prompt-extractor\ndescription: ${styleSkillDescription}\n---\n# Image Style Prompt Extractor`
        }
      ]
    }
  });
  expect(styleSkill.response.status === 201, "style metadata skill create returns 201");

  const kidsSkillDescription =
    "Generate safe, premium children portrait and kids campaign image prompts. Use when Codex is asked to create or refine prompts for children's portraits, kids fashion editorials, childhood campaign posters, Korean kids photography, kawaii scrapbook posters, playful studio portraits, anime-style child subject transformations, or child-brand visual art direction.";
  const kidsSkill = await requestJson(app, "/api/agent-skills", {
    method: "POST",
    body: {
      slug: "kids-portrait-generator",
      name: "kids-portrait-generator",
      description: kidsSkillDescription,
      enabled: true,
      triggerMode: "auto",
      triggerKeywords: [],
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: kids-portrait-generator\ndescription: ${kidsSkillDescription}\n---\n# Kids Portrait Generator`
        }
      ]
    }
  });
  expect(kidsSkill.response.status === 201, "kids portrait metadata skill create returns 201");

  const availableLoadout = skillStore.resolveAvailablePlanningSkillLoadout();
  const availableSlugs = availableLoadout.skills.map((skill) => skill.slug);
  expect(
    availableSlugs.includes("kids-portrait-generator"),
    "DeepAgent runtime loadout exposes the kids portrait skill for model-side matching"
  );
  expect(
    availableSlugs.includes("image-style-prompt-extractor"),
    "DeepAgent runtime loadout exposes the style extractor skill for model-side matching"
  );

  const importedMarkdown = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File(
      ["---\nname: Imported Markdown Skill\ndescription: Imported from markdown.\nmetadata:\n  version: \"1\"\n---\n# Imported"],
      "imported-markdown-skill.md",
      { type: "text/markdown" }
    )
  ));
  expect(importedMarkdown.response.status === 201, "markdown Agent skill import returns 201");
  expect(isRecord(importedMarkdown.body.skill) && importedMarkdown.body.skill.slug === "imported-markdown-skill", "markdown import uses metadata slug");

  const zipBytes = zipSync({
    "zip-skill/SKILL.md": strToU8(
      "---\nname: Imported Zip Skill\ndescription: Imported from zip.\nmetadata:\n  version: \"1\"\n---\n# Imported Zip"
    ),
    "zip-skill/references/guide.md": strToU8("# Guide\nKeep it brief.")
  });
  const importedZip = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File([arrayBufferFromUint8(zipBytes)], "imported-zip-skill.zip", { type: "application/zip" })
  ));
  expect(importedZip.response.status === 201, "zip Agent skill import returns 201");
  expect(isRecord(importedZip.body.skill) && importedZip.body.skill.fileCount === 2, "zip import preserves reference files");

  const badZip = zipSync({
    "../SKILL.md": strToU8("# Bad Zip")
  });
  const rejected = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File([arrayBufferFromUint8(badZip)], "bad-skill.zip", { type: "application/zip" })
  ));
  expect(rejected.response.status === 400, "invalid Agent skill upload is rejected");
  expect(isRecord(rejected.body.error), "invalid upload returns error body");

  // A highly compressible archive expands far past the skill size limits. The import must stop
  // inflating as soon as a limit is crossed instead of materialising the whole file first.
  const bombBytes = zipSync({ "bomb-skill/SKILL.md": new Uint8Array(256 * 1024 * 1024) }, { level: 9 });
  expect(bombBytes.byteLength < 1024 * 1024, "zip bomb fixture is small while compressed");
  const rssBefore = process.memoryUsage().rss;
  const bomb = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File([arrayBufferFromUint8(bombBytes)], "bomb-skill.zip", { type: "application/zip" })
  ));
  const rssAfter = process.memoryUsage().rss;
  expect(bomb.response.status === 400, "oversized zip entry is rejected");
  expect(isRecord(bomb.body.error) && bomb.body.error.code === "agent_skill_invalid_file", "oversized zip entry keeps the file size error code");
  expect(rssAfter - rssBefore < 96 * 1024 * 1024, "oversized zip entry is rejected without inflating it into memory");

  // An archive may omit the entry size (streaming writers do), so the bytes actually produced
  // are counted as well. The fixture rewrites a 2 MB entry to carry a data descriptor instead
  // of a declared size.
  const undeclared = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File([arrayBufferFromUint8(zipWithUndeclaredEntrySize(new TextEncoder().encode(" ".repeat(2 * 1024 * 1024))))], "undeclared-skill.zip", {
      type: "application/zip"
    })
  ));
  expect(undeclared.response.status === 400, "oversized zip entry without a declared size is rejected");
  expect(
    isRecord(undeclared.body.error) && undeclared.body.error.code === "agent_skill_invalid_file",
    "oversized undeclared zip entry keeps the file size error code"
  );

  const notAZip = await requestMultipart(app, "/api/agent-skills/import", formDataWithFile(
    new File(["this is not a zip archive"], "not-a-skill.zip", { type: "application/zip" })
  ));
  expect(notAZip.response.status === 400, "unreadable zip is rejected");
  expect(
    isRecord(notAZip.body.error) && notAZip.body.error.code === "agent_skill_import_failed",
    "unreadable zip keeps the import error code"
  );
}

async function requestJson(
  app: RequestApp,
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await app.request(path, {
    method: options?.method ?? "GET",
    headers: options?.body === undefined ? undefined : { "content-type": "application/json" },
    body: options?.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const body = (await response.json()) as unknown;
  expect(isRecord(body), `${path} response body is an object`);
  return { response, body };
}

async function requestMultipart(
  app: RequestApp,
  path: string,
  formData: FormData
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await app.request(path, {
    method: "POST",
    body: formData
  });
  const body = (await response.json()) as unknown;
  expect(isRecord(body), `${path} multipart response body is an object`);
  return { response, body };
}

function formDataWithFile(file: File): FormData {
  const formData = new FormData();
  formData.set("file", file);
  return formData;
}

function arrayBufferFromUint8(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

// Rewrites a single-entry zip so its local header declares no sizes and the entry is followed by
// a data descriptor, which is how streaming zip writers emit files of unknown length.
function zipWithUndeclaredEntrySize(content: Uint8Array): Uint8Array {
  const zipped = Buffer.from(zipSync({ "undeclared-skill/SKILL.md": content }));
  const nameLength = (zipped[26] ?? 0) | ((zipped[27] ?? 0) << 8);
  const extraLength = (zipped[28] ?? 0) | ((zipped[29] ?? 0) << 8);
  const dataEnd = 30 + nameLength + extraLength + zipped.readUInt32LE(18);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  zipped.copy(descriptor, 4, 14, 18);
  zipped.copy(descriptor, 8, 18, 26);
  const rewritten = Buffer.concat([zipped.subarray(0, dataEnd), descriptor, zipped.subarray(dataEnd)]);
  rewritten[6] = (rewritten[6] ?? 0) | 0x08;
  rewritten.fill(0, 18, 26);
  return new Uint8Array(rewritten);
}

async function openWebSocketProbe(url: string): Promise<WebSocketProbe> {
  const socket = new WebSocket(url);
  const probe = new WebSocketProbe(socket);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", () => resolveOpen());
    socket.once("error", rejectOpen);
  });
  return probe;
}

class WebSocketProbe {
  private readonly queue: Record<string, unknown>[] = [];
  private readonly waiters: Array<(value: Record<string, unknown>) => void> = [];

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const parsed = JSON.parse(rawDataToString(data)) as unknown;
      expect(isRecord(parsed), "WebSocket event is an object");
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
        return;
      }
      this.queue.push(parsed);
    });
  }

  next(): Promise<Record<string, unknown>> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }

    return new Promise((resolveNext, rejectNext) => {
      let waiter: (value: Record<string, unknown>) => void;
      const timeout = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        rejectNext(new Error("Timed out waiting for WebSocket event."));
      }, 2000);
      waiter = (value: Record<string, unknown>): void => {
        clearTimeout(timeout);
        resolveNext(value);
      };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close();
    }
  }
}

function rawDataToString(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }

  return Buffer.from(data).toString("utf8");
}

function expectEventShape(value: Record<string, unknown>, label: string): void {
  expect(isRecord(value.apiKey), `${label} includes apiKey`);
  expect(typeof value.baseUrl === "string", `${label} includes baseUrl`);
  expect(typeof value.model === "string", `${label} includes model`);
  expect(typeof value.timeoutMs === "number", `${label} includes timeoutMs`);
  expect(typeof value.supportsVision === "boolean", `${label} includes supportsVision`);
}

function expectSecretView(value: unknown, label: string): SecretView {
  expect(isRecord(value), `${label} is an object`);
  expect(typeof value.hasSecret === "boolean", `${label} includes hasSecret`);
  if (value.value !== undefined) {
    expect(typeof value.value === "string", `${label} value is a string`);
  }

  return value as unknown as SecretView;
}

function expectEventType(value: Record<string, unknown>, type: string): void {
  expect(value.type === type, `expected ${type} event`);
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

await main();
