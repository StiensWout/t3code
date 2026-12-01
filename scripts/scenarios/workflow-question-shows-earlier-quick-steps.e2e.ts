import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const FILE = `${T3_HOME}/workflows/release-context.ts`;
const DEFINITION = `export default T3.workflow("release-context", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* T3.step("Prepare release", { returns: Schema.String }, Effect.succeed("Ready for review"));
    yield* Effect.all([
      T3.ask("Release approval", { title: "Ship the release?", choices: ["Ship", "Hold"] }),
      Effect.gen(function* () {
        yield* T3.wait("inventory", { returns: Schema.String });
        yield* T3.step("Refresh inventory", { returns: Schema.String }, Effect.succeed("Inventory refreshed"));
        yield* T3.step("Record inventory", { returns: Schema.String }, Effect.succeed("Inventory recorded"));
      }),
    ], { concurrency: "unbounded" });
  }));
`;

test(
  "A waiting question shows the quick steps from before it was asked",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    const setWorkflows = (enabled: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          const previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
          yield* client["server.updateSettings"]({ patch: { workflowsEnabled: enabled } });
          return previous;
        }).pipe(Effect.scoped),
      );
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(FILE, DEFINITION);
      }),
    );
    const previous = await setWorkflows(true);
    try {
      const cli = makeState(T3_HOME).cli;
      const started = await runPromise(
        cli(["workflow", "start", "release-context", "--key", "one", "--json"]),
      );
      const { run } = JSON.parse(started.stdout);
      await t3.open(`/workflows?run=${run.runId}`);

      await screen.getByRole("button", "Ship", { exact: true }).waitFor();
      await runPromise(
        cli(["workflow", "signal", '"ready"', "--run", run.runId, "--wait", "inventory"]),
      );
      await screen.getByRole("button", /Refresh inventory · Record inventory/).waitFor();

      const context = screen.getByRole("region", "What happened");
      await app.screenshot("waiting-question-context");
      await expect(context).toContainText("Prepare release");
      await expect(context).not.toContainText("Refresh inventory");
      await expect(context).not.toContainText("Record inventory");
    } finally {
      await runPromise(FileSystem.FileSystem.use((fs) => fs.remove(FILE, { force: true })));
      await setWorkflows(previous);
    }
  },
);
