import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentAuthorizationError,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  RpcScopeAuthorization,
  WS_METHODS,
  WorkflowRequestError,
  WorkflowRunDetail,
  WorkflowRunGetInput,
  WorkflowRunsSubscribeInput,
  WorkflowRunsUpdate,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
  type WorkflowStep,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadToolSessionConnector,
  ThreadUsageError,
} from "./thread.ts";
import {
  WorkflowWaitError,
  type WorkflowWaitSession,
  WorkflowWaitSessionConnector,
  type WorkflowWaitSessionConnectorFn,
  waitForWorkflowRun,
  workflowCommand,
} from "./workflow.ts";

const makeRun = (
  status: WorkflowRun["status"],
  overrides: Partial<WorkflowRun> = {},
): WorkflowRun => ({
  runId: "run-1",
  workflow: "review",
  version: 1,
  title: "review pr-1",
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: ["running", "waiting", "paused"].includes(status) ? null : "2026-11-20T00:00:00.000Z",
  ...overrides,
});

const makeStep = (overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
  name: "build",
  kind: "step",
  status: "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:01.000Z",
  ...overrides,
});

const makeQuestion = (overrides: Partial<WorkflowQuestion> = {}): WorkflowQuestion => ({
  runId: "run-1",
  name: "approve",
  request: { title: "Ship it?", choices: ["Ship", "Hold"] },
  kind: "release",
  askedAt: "2026-11-20T00:00:01.000Z",
  thread: null,
  ...overrides,
});

const makeDetail = (
  run: WorkflowRun,
  overrides: Partial<WorkflowRunDetail> = {},
): WorkflowRunDetail => ({
  run,
  steps: [],
  references: [],
  questions: [],
  ...overrides,
});

const makeSnapshot = (overrides: Partial<WorkflowRunsSnapshot> = {}): WorkflowRunsSnapshot => ({
  workflows: [],
  runs: [],
  questions: [],
  ...overrides,
});

/** Runs `t3 workflow <args>` against a live-looking server whose t3_workflow is `call`. */
const runCli = (args: ReadonlyArray<string>, call: McpToolSession["call"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push(input);
            return call(tool, input);
          },
        }),
      ),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return { error, calls, errors: yield* TestConsole.errorLines };
  }).pipe(
    Effect.scoped,
    // Not this process's own: a test run inside an agent's thread would answer as that thread.
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

/** Answers each action with the run in `status`, as the server does. */
const serving =
  (status: WorkflowRun["status"]): McpToolSession["call"] =>
  () =>
    Effect.succeed({ structuredContent: { run: makeRun(status), steps: [] } });

it.effect("cancel sends --reason, and steers nothing when the run cannot take it", () =>
  Effect.gen(function* () {
    const cancelled = yield* runCli(
      ["cancel", "run-1", "--reason", "superseded"],
      serving("running"),
    );
    assert.deepStrictEqual(cancelled.calls.at(-1), {
      action: "cancel",
      runId: "run-1",
      reason: "superseded",
    });

    for (const [command, status, said] of [
      ["cancel", "completed", "Run run-1 is completed; nothing to cancel."],
      ["resume", "waiting", "Run run-1 is waiting; nothing to resume."],
      ["resume", "cancelled", "Run run-1 is cancelled; nothing to resume."],
    ] as const) {
      const { error, calls, errors } = yield* runCli([command, "run-1"], serving(status));
      assert.isUndefined(error, command);
      assert.deepStrictEqual(
        calls.map((input) => input.action),
        ["read"],
      );
      assert.include(errors, said);
    }
  }),
);

it.effect("list pages with --limit and --before, and says on stderr when more runs follow", () =>
  Effect.gen(function* () {
    const page =
      (more: boolean): McpToolSession["call"] =>
      () =>
        Effect.succeed({ structuredContent: { runs: [makeRun("completed")], more } });
    // Stderr is kept across calls in a test, so the quiet last page goes first.
    const last = yield* runCli(["list", "--limit", "1", "--before", "run-0"], page(false));
    assert.isUndefined(last.error);
    assert.deepStrictEqual(last.calls, [{ action: "list", limit: 1, before: "run-0" }]);
    assert.deepStrictEqual(last.errors, []);

    const first = yield* runCli(["list", "--limit", "1"], page(true));
    assert.deepStrictEqual(first.calls, [{ action: "list", limit: 1 }]);
    assert.include(first.errors, "More runs follow: pass --before run-1 for the next page.");
  }),
);

/** Runs `t3 workflow wait ...` against a live-looking server with a custom wait session connector. */
const runWaitCli = (
  args: ReadonlyArray<string>,
  connector: WorkflowWaitSessionConnectorFn,
  options: { readonly running?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-wait-cli-" });
    if (options.running !== false) {
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
    }
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      "wait",
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(WorkflowWaitSessionConnector, connector),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    const lines = (yield* TestConsole.logLines).map((line) => String(line));
    const errors = (yield* TestConsole.errorLines).map((line) => String(line));
    return { error, lines, errors, baseDir };
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const staticSession = (
  snapshot: WorkflowRunsSnapshot,
  detail: WorkflowRunDetail,
): WorkflowWaitSession => ({
  subscribe: () => Stream.concat(Stream.make(snapshot), Stream.never),
  get: () => Effect.succeed(detail),
});

it.effect(
  "wait returns immediately for already-completed, stopped, skipped, cancelled, paused, and asking runs",
  () =>
    Effect.gen(function* () {
      const fullResult = { shipped: "v1.2.3", notes: "line 1\nline 2" };
      const completedRun = makeRun("completed", { result: fullResult });
      const step = makeStep({ name: "release" });
      const completed = yield* waitForWorkflowRun(
        staticSession(
          makeSnapshot({ runs: [makeRun("completed", { result: "line 1" })] }),
          makeDetail(completedRun, { steps: [step] }),
        ),
        "run-1",
      );
      assert.deepStrictEqual(completed, {
        outcome: "completed",
        run: completedRun,
        steps: [step],
        questions: [],
      });

      for (const status of ["stopped", "skipped", "cancelled"] as const) {
        const run = makeRun(status, { detail: `ended: ${status}` });
        const settled = yield* waitForWorkflowRun(
          staticSession(makeSnapshot({ runs: [run] }), makeDetail(run)),
          "run-1",
        );
        assert.strictEqual(settled.outcome, status);
        assert.deepStrictEqual(settled.run, run);
        assert.deepStrictEqual(settled.questions, []);
      }

      const question = makeQuestion();
      const askingRun = makeRun("waiting", { detail: "approve" });
      const asking = yield* waitForWorkflowRun(
        staticSession(
          makeSnapshot({ runs: [askingRun], questions: [question] }),
          makeDetail(askingRun, { questions: [question] }),
        ),
        "run-1",
      );
      assert.strictEqual(asking.outcome, "needs_input");
      assert.deepStrictEqual(asking.questions, [question]);

      const pausedRun = makeRun("paused", { detail: "build step failed" });
      const paused = yield* waitForWorkflowRun(
        staticSession(makeSnapshot({ runs: [pausedRun] }), makeDetail(pausedRun)),
        "run-1",
      );
      assert.strictEqual(paused.outcome, "needs_input");
      assert.deepStrictEqual(paused.run, pausedRun);
      assert.deepStrictEqual(paused.questions, []);
    }),
);

it.effect("wait subscribes to updates without polling on unrelated or non-input changes", () =>
  Effect.gen(function* () {
    const updates = yield* Queue.unbounded<WorkflowRunsUpdate>();
    const initialRead = yield* Deferred.make<void>();
    const gets: Array<string> = [];
    const running = makeRun("running");
    const workingAgent = makeRun("waiting", { detail: "agent fix" });
    const asking = makeRun("waiting", { detail: "approve" });
    const question = makeQuestion();
    let current = makeDetail(running);

    const session: WorkflowWaitSession = {
      subscribe: () => Stream.fromQueue(updates),
      get: (runId) =>
        Effect.gen(function* () {
          gets.push(runId);
          const detail = current;
          yield* Deferred.succeed(initialRead, undefined);
          return detail;
        }),
    };

    const waiting = yield* Effect.forkChild(waitForWorkflowRun(session, "run-1"));
    yield* Queue.offer(updates, makeSnapshot({ runs: [running] }));
    yield* Deferred.await(initialRead);
    // Unrelated run finishing and agent work on run-1 do not trigger extra `get` reads.
    yield* Queue.offer(updates, {
      _tag: "changed",
      runs: [makeRun("completed", { runId: "other-run" })],
      removed: [],
      questions: [],
      closed: [],
    });
    current = makeDetail(workingAgent);
    yield* Queue.offer(updates, {
      _tag: "changed",
      runs: [workingAgent],
      removed: [],
      questions: [],
      closed: [],
    });
    // Now run-1 asks a question.
    current = makeDetail(asking, { questions: [question] });
    yield* Queue.offer(updates, {
      _tag: "changed",
      runs: [asking],
      removed: [],
      questions: [question],
      closed: [],
    });

    const settled = yield* Fiber.join(waiting);
    assert.strictEqual(settled.outcome, "needs_input");
    assert.deepStrictEqual(settled.questions, [question]);
    assert.deepStrictEqual(gets, ["run-1", "run-1"]);
  }),
);

it.effect(
  "wait handles subscription races: transitions before or right after initial read, and transient questions",
  () =>
    Effect.gen(function* () {
      // Race 1: run finishes between frame 1 ("running") and the initial `get`.
      const completedRun = makeRun("completed", { result: { ok: true } });
      const raceBeforeGet = yield* waitForWorkflowRun(
        staticSession(makeSnapshot({ runs: [makeRun("running")] }), makeDetail(completedRun)),
        "run-1",
      );
      assert.strictEqual(raceBeforeGet.outcome, "completed");
      assert.deepStrictEqual(raceBeforeGet.run.result, { ok: true });

      // Race 2: run finishes while initial `get` is returning "running"; the already-active
      // subscription buffers the transition so the wait loop receives it immediately.
      const updates = yield* Queue.unbounded<WorkflowRunsUpdate>();
      const getStarted = yield* Deferred.make<void>();
      const releaseGet = yield* Deferred.make<void>();
      const running = makeRun("running");
      const cancelled = makeRun("cancelled", { detail: "superseded" });
      let readCount = 0;

      const session: WorkflowWaitSession = {
        subscribe: () => Stream.fromQueue(updates),
        get: () =>
          Effect.gen(function* () {
            readCount += 1;
            if (readCount === 1) {
              yield* Deferred.succeed(getStarted, undefined);
              yield* Deferred.await(releaseGet);
              return makeDetail(running);
            }
            return makeDetail(cancelled);
          }),
      };

      const waiting = yield* Effect.forkChild(waitForWorkflowRun(session, "run-1"));
      yield* Queue.offer(updates, makeSnapshot({ runs: [running] }));
      yield* Deferred.await(getStarted);
      // Transition arrives on the subscription before the initial `get` finishes.
      yield* Queue.offer(updates, {
        _tag: "changed",
        runs: [cancelled],
        removed: [],
        questions: [],
        closed: [],
      });
      yield* Deferred.succeed(releaseGet, undefined);

      const raced = yield* Fiber.join(waiting);
      assert.strictEqual(raced.outcome, "cancelled");
      assert.deepStrictEqual(raced.run, cancelled);

      // Race 3: subscription reports an open question, but by the time `get` checks it the
      // question was already answered; wait keeps listening until the run actually completes.
      const updates3 = yield* Queue.unbounded<WorkflowRunsUpdate>();
      const question = makeQuestion();
      const responses = [makeDetail(running), makeDetail(running), makeDetail(completedRun)];
      const waiting3 = yield* Effect.forkChild(
        waitForWorkflowRun(
          {
            subscribe: () => Stream.fromQueue(updates3),
            get: () => Effect.succeed(responses.shift()!),
          },
          "run-1",
        ),
      );
      yield* Queue.offer(updates3, makeSnapshot({ runs: [running] }));
      yield* Queue.offer(updates3, {
        _tag: "changed",
        runs: [makeRun("waiting", { detail: "approve" })],
        removed: [],
        questions: [question],
        closed: [],
      });
      yield* Queue.offer(updates3, {
        _tag: "changed",
        runs: [completedRun],
        removed: [],
        questions: [],
        closed: [{ runId: "run-1", name: "approve" }],
      });
      const finalResult = yield* Fiber.join(waiting3);
      assert.strictEqual(finalResult.outcome, "completed");
      assert.strictEqual(responses.length, 0);
    }),
);

it.effect(
  "wait wakes when an invoked child run asks a question or pauses, and tracks unlisted runs",
  () =>
    Effect.gen(function* () {
      const updates = yield* Queue.unbounded<WorkflowRunsUpdate>();
      const parent = makeRun("waiting", { detail: "sub" });
      const child = makeRun("waiting", {
        runId: "child-1",
        parentRunId: "run-1",
        parentStep: "sub",
        detail: "approve",
      });
      const childQuestion = makeQuestion({ runId: "child-1", name: "approve" });
      const pausedChild = makeRun("paused", {
        runId: "child-1",
        parentRunId: "run-1",
        parentStep: "sub",
        detail: "step failed",
      });
      const details = new Map<string, WorkflowRunDetail>([
        ["run-1", makeDetail(parent, { children: [child] })],
        ["child-1", makeDetail(child, { questions: [childQuestion] })],
      ]);

      const waitingChildQuestion = yield* Effect.forkChild(
        waitForWorkflowRun(
          {
            subscribe: () => Stream.fromQueue(updates),
            get: (runId) => Effect.succeed(details.get(runId)!),
          },
          "run-1",
        ),
      );
      yield* Queue.offer(updates, makeSnapshot({ runs: [parent] }));
      yield* Queue.offer(updates, {
        _tag: "changed",
        runs: [child],
        removed: [],
        questions: [childQuestion],
        closed: [],
      });
      const asked = yield* Fiber.join(waitingChildQuestion);
      assert.strictEqual(asked.outcome, "needs_input");
      assert.deepStrictEqual(asked.questions, [childQuestion]);

      // Paused child run wakes parent with `pausedChildren`.
      details.set("run-1", makeDetail(parent, { children: [pausedChild] }));
      details.set("child-1", makeDetail(pausedChild));
      const paused = yield* waitForWorkflowRun(
        {
          subscribe: () =>
            Stream.concat(Stream.make(makeSnapshot({ runs: [parent, pausedChild] })), Stream.never),
          get: (runId) => Effect.succeed(details.get(runId)!),
        },
        "run-1",
      );
      assert.strictEqual(paused.outcome, "needs_input");
      assert.deepStrictEqual(paused.pausedChildren, [pausedChild]);

      // Unlisted run: absent from snapshot, rechecked on update frames.
      const unlistedUpdates = yield* Queue.unbounded<WorkflowRunsUpdate>();
      let unlistedDetail = makeDetail(makeRun("running", { runId: "old-run" }));
      const waitingUnlisted = yield* Effect.forkChild(
        waitForWorkflowRun(
          {
            subscribe: () => Stream.fromQueue(unlistedUpdates),
            get: () => Effect.succeed(unlistedDetail),
          },
          "old-run",
        ),
      );
      yield* Queue.offer(unlistedUpdates, makeSnapshot({ runs: [] }));
      unlistedDetail = makeDetail(makeRun("completed", { runId: "old-run", result: 42 }));
      yield* Queue.offer(unlistedUpdates, {
        _tag: "changed",
        runs: [],
        removed: [],
        questions: [],
        closed: [],
      });
      const unlistedSettled = yield* Fiber.join(waitingUnlisted);
      assert.strictEqual(unlistedSettled.outcome, "completed");
      assert.strictEqual(unlistedSettled.run.result, 42);
    }),
);

it.effect(
  "wait cleans up subscription, connector scope, and auth session on cancellation or error",
  () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const streamCleaned = yield* Deferred.make<void>();
      const connectorCleaned = yield* Deferred.make<void>();
      const config = yield* ServerConfig.ServerConfig;
      const baseDir = config.baseDir;
      yield* persistServerRuntimeState({
        path: config.serverRuntimeStatePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });

      const connector: WorkflowWaitSessionConnectorFn = () =>
        Effect.acquireRelease(
          Effect.succeed<WorkflowWaitSession>({
            subscribe: () =>
              Stream.unwrap(
                Effect.acquireRelease(Deferred.succeed(subscribed, undefined), () =>
                  Deferred.succeed(streamCleaned, undefined).pipe(Effect.asVoid),
                ).pipe(
                  Effect.as(
                    Stream.concat(
                      Stream.make(makeSnapshot({ runs: [makeRun("running")] })),
                      Stream.never,
                    ),
                  ),
                ),
              ),
            get: () => Effect.succeed(makeDetail(makeRun("running"))),
          }),
          () => Deferred.succeed(connectorCleaned, undefined).pipe(Effect.asVoid),
        );

      const fiber = yield* Effect.forkChild(
        Command.runWith(workflowCommand, { version: "0.0.0" })([
          "wait",
          "run-1",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.provideService(WorkflowWaitSessionConnector, connector)),
      );
      const subscribedOrEnded = yield* Effect.raceFirst(
        Deferred.await(subscribed).pipe(Effect.as("subscribed" as const)),
        Fiber.await(fiber).pipe(Effect.map((exit) => ({ ended: exit }) as const)),
      );
      assert.strictEqual(subscribedOrEnded, "subscribed");
      yield* Fiber.interrupt(fiber);

      yield* Deferred.await(streamCleaned);
      yield* Deferred.await(connectorCleaned);

      // The CLI auth session created for the wait was revoked on interruption.
      const sessions = yield* EnvironmentAuth.EnvironmentAuth.pipe(
        Effect.flatMap((auth) => auth.listSessions()),
        Effect.provide(
          EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
        ),
      );
      assert.deepStrictEqual(sessions, []);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-workflow-wait-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect(
  "wait prints JSON and text output and reports errors cleanly without corrupting stdout",
  () =>
    Effect.gen(function* () {
      const question = makeQuestion();
      const askingRun = makeRun("waiting", { detail: "approve" });
      const step = makeStep({ name: "approve", kind: "ask", status: "running", endedAt: null });
      const askingDetail = makeDetail(askingRun, { steps: [step], questions: [question] });

      const jsonOut = yield* runWaitCli(["run-1", "--json"], () =>
        Effect.succeed(
          staticSession(makeSnapshot({ runs: [askingRun], questions: [question] }), askingDetail),
        ),
      );
      assert.isUndefined(jsonOut.error);
      assert.deepStrictEqual(jsonOut.errors, []);
      assert.deepStrictEqual(JSON.parse(jsonOut.lines.at(-1)!), {
        outcome: "needs_input",
        run: askingRun,
        steps: [step],
        questions: [question],
      });

      const textOut = yield* runWaitCli(["run-1"], () =>
        Effect.succeed(
          staticSession(makeSnapshot({ runs: [askingRun], questions: [question] }), askingDetail),
        ),
      );
      assert.isUndefined(textOut.error);
      assert.isTrue(
        textOut.lines.some((line) => line.includes("run-1") && line.includes("waiting")),
      );
      assert.isTrue(
        textOut.lines.some((line) => line.includes("approve") && line.includes("release")),
      );

      // Blank run id fails locally before connecting.
      let connected = false;
      const blank = yield* runWaitCli(["   "], () => {
        connected = true;
        return Effect.die("should not connect");
      });
      assert.isFalse(connected);
      assert.instanceOf(blank.error, ThreadUsageError);

      // No running server reports ThreadServerNotRunningError.
      const noServer = yield* runWaitCli(["run-1"], () => Effect.die("should not connect"), {
        running: false,
      });
      assert.instanceOf(noServer.error, ThreadServerNotRunningError);

      // Server refusal (run not found) prints nothing to stdout even with --json.
      const notFound = yield* runWaitCli(["missing", "--json"], () =>
        Effect.succeed({
          subscribe: () => Stream.concat(Stream.make(makeSnapshot()), Stream.never),
          get: () =>
            Effect.fail(new WorkflowWaitError({ detail: "Workflow run missing was not found." })),
        }),
      );
      assert.instanceOf(notFound.error, WorkflowWaitError);
      assert.include(notFound.errors, "Workflow run missing was not found.");

      // Subscription ending before the run settles fails rather than exiting 0.
      const closedStream = yield* runWaitCli(["run-1"], () =>
        Effect.succeed({
          subscribe: () => Stream.make(makeSnapshot({ runs: [makeRun("running")] })),
          get: () => Effect.succeed(makeDetail(makeRun("running"))),
        }),
      );
      assert.instanceOf(closedStream.error, WorkflowWaitError);
      assert.isTrue(
        closedStream.errors.some((line) =>
          line.includes("closed the workflow subscription before run run-1 settled"),
        ),
      );

      // Transport error mid-wait reports ThreadServerUnreachableError.
      const broken = yield* runWaitCli(["run-1"], () =>
        Effect.succeed({
          subscribe: () =>
            Stream.concat(
              Stream.make(makeSnapshot({ runs: [makeRun("running")] })),
              Stream.fail(
                new ThreadServerUnreachableError({
                  origin: "http://127.0.0.1:3773",
                  cause: new Error("socket closed"),
                }),
              ),
            ),
          get: () => Effect.succeed(makeDetail(makeRun("running"))),
        }),
      );
      assert.instanceOf(broken.error, ThreadServerUnreachableError);
    }),
);

const WorkflowWaitTestRpcs = RpcGroup.make(
  Rpc.make(WS_METHODS.workflowsSubscribe, {
    payload: WorkflowRunsSubscribeInput,
    success: WorkflowRunsUpdate,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(WS_METHODS.workflowsGet, {
    payload: WorkflowRunGetInput,
    success: WorkflowRunDetail,
    error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
  }),
).middleware(RpcScopeAuthorization);

it.live(
  "wait connects over the real /ws RPC endpoint with wsTicket auth and cleans up its session",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const baseDir = config.baseDir;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const updates = yield* Queue.unbounded<WorkflowRunsUpdate>();
      const running = makeRun("running");
      const completed = makeRun("completed", { result: { deployed: "v2" } });
      const step = makeStep({ name: "deploy" });
      let currentDetail = makeDetail(running);
      const subscribed = yield* Deferred.make<void>();
      const unsubscribed = yield* Deferred.make<void>();
      const getStarted = yield* Deferred.make<void>();

      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const rpcHandlers = WorkflowWaitTestRpcs.toLayer({
        [WS_METHODS.workflowsSubscribe]: () =>
          Stream.unwrap(
            Effect.acquireRelease(Deferred.succeed(subscribed, undefined), () =>
              Deferred.succeed(unsubscribed, undefined).pipe(Effect.asVoid),
            ).pipe(Effect.as(Stream.fromQueue(updates))),
          ),
        [WS_METHODS.workflowsGet]: ({ runId }) =>
          Effect.gen(function* () {
            if (runId !== "run-1") {
              return yield* new WorkflowRequestError({
                message: `Workflow run ${runId} was not found.`,
              });
            }
            yield* Deferred.succeed(getStarted, undefined);
            return currentDetail;
          }),
      });
      const wsRoute = HttpRouter.add(
        "GET",
        "/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://127.0.0.1");
          assert.strictEqual(
            url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM),
            String(ORCHESTRATION_PROTOCOL_VERSION),
          );
          const session = yield* auth.authenticateWebSocketUpgrade(request, "rpc");
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(WorkflowWaitTestRpcs).pipe(
            Effect.provide(
              Layer.merge(
                Layer.succeed(RpcServer.Protocol, protocol),
                RpcAuthorization.layer(session.scopes),
              ),
            ),
            Effect.forkScoped,
          );
          return yield* httpEffect;
        }).pipe(Effect.provide(Layer.merge(RpcSerialization.layerJson, rpcHandlers))),
      );
      yield* HttpRouter.serve(wsRoute, { disableListenLog: true }).pipe(Layer.build);
      const httpServer = yield* HttpServer.HttpServer;
      if (httpServer.address._tag === "UnixPathAddress") {
        return yield* Effect.die("Expected a TCP test server address");
      }
      const address = httpServer.address;

      yield* persistServerRuntimeState({
        path: config.serverRuntimeStatePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        }),
      });

      const waitFiber = yield* Effect.forkChild(
        Command.runWith(workflowCommand, { version: "0.0.0" })([
          "wait",
          "run-1",
          "--json",
          "--base-dir",
          baseDir,
        ]),
      );

      const subscribedOrEnded = yield* Effect.raceFirst(
        Deferred.await(subscribed).pipe(Effect.as("subscribed" as const)),
        Fiber.await(waitFiber).pipe(Effect.map((exit) => ({ ended: exit }) as const)),
      );
      assert.strictEqual(subscribedOrEnded, "subscribed");
      yield* Queue.offer(updates, makeSnapshot({ runs: [running] }));
      yield* Deferred.await(getStarted);
      currentDetail = makeDetail(completed, { steps: [step] });
      yield* Queue.offer(updates, {
        _tag: "changed",
        runs: [completed],
        removed: [],
        questions: [],
        closed: [],
      });

      yield* Fiber.join(waitFiber);
      yield* Deferred.await(unsubscribed);

      const lines = (yield* TestConsole.logLines).map((line) => String(line));
      assert.deepStrictEqual(JSON.parse(lines.at(-1)!), {
        outcome: "completed",
        run: completed,
        steps: [step],
        questions: [],
      });
      assert.deepStrictEqual(yield* auth.listSessions(), []);

      // Unknown run over real /ws fails with the server's WorkflowRequestError and revokes its session.
      const linesBeforeError = (yield* TestConsole.logLines).length;
      yield* Queue.offer(updates, makeSnapshot());
      const unknownError = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
        "wait",
        "missing",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.instanceOf(unknownError, WorkflowWaitError);
      assert.strictEqual(unknownError.message, "Workflow run missing was not found.");
      assert.strictEqual((yield* TestConsole.logLines).length, linesBeforeError);
      assert.deepStrictEqual(yield* auth.listSessions(), []);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(References.MinimumLogLevel, "Error"),
      Effect.provide(
        (() => {
          const configLayer = ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-workflow-wait-ws-base-",
          }).pipe(Layer.provide(NodeServices.layer));
          return Layer.mergeAll(
            Layer.fresh(TestConsole.layer),
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            NodeHttpServer.layerTest,
            configLayer,
            EnvironmentAuth.layerRuntime.pipe(
              Layer.provide(configLayer),
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
            ),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
          );
        })(),
      ),
    ),
);
