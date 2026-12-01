/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const FILE = `${T3_HOME}/workflows/approval.ts`;
const DEFINITION = `export default T3.workflow("approval", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* Effect.all(
      Array.from({ length: 28 }, (_, index) => T3.sleep("Check " + (index + 1), "100 millis")),
      { concurrency: "unbounded" },
    );
    yield* T3.ask("Release approval", { title: "Ship the release?", links: [{ label: "Release notes", url: "https://example.com" }], choices: ["Ship", { value: "Hold", description: "Wait for the release checks to finish. ".repeat(100) }] });
    yield* T3.ask("Follow-up", { title: "Keep monitoring?", choices: ["Continue"] });
  }));
`;

test(
  "Clicking a question in the timeline brings its answer choices into view",
  WEB,
  async ({ t3, app, browser, screen }) => {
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
        cli(["workflow", "start", "approval", "--key", "one", "--json"]),
      );
      const { run } = JSON.parse(started.stdout);
      await t3.open(`/workflows?run=${run.runId}`);

      await screen.getByRole("button", "Ship", { exact: true }).waitFor();
      const questionRow = screen.getByRole("button", /Release approval.*Asks you/);
      await questionRow.scrollIntoView();
      const answerOnScreen = () =>
        browser.evaluate(() => {
          const card = document.querySelector('section[aria-label="Ship the release?"]');
          const ship = Array.from(card?.querySelectorAll("button") ?? []).find(
            (button) => button.textContent?.trim() === "Ship",
          );
          if (!ship) return false;
          const { x, y, width, height } = ship.getBoundingClientRect();
          return ship.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        });
      if (await answerOnScreen())
        throw new Error("Scrolling to the question row did not move the answer choices offscreen.");
      await questionRow.click();

      await app.screenshot("timeline-question-click");
      await expect.poll(answerOnScreen).toBe(true);

      await questionRow.focus();
      await browser.keyboard.down("Enter");
      await browser.keyboard.down("Enter");
      await browser.keyboard.up("Enter");
      await browser.keyboard.press("Tab");
      const ship = screen.getByRole("button", "Ship", { exact: true });
      await expect(ship).toBeFocused();
      await ship.click();
      await screen.getByRole("button", /Follow-up.*Asks you/).click();
      const promptOnScreen = () =>
        browser.evaluate(() => {
          const title = document.querySelector('section[aria-label="Keep monitoring?"] h3');
          const box = title?.getBoundingClientRect();
          return !!box && document.elementFromPoint(box.x + 5, box.y + 5) === title;
        });
      await expect.poll(promptOnScreen).toBe(true);
    } finally {
      await runPromise(FileSystem.FileSystem.use((fs) => fs.remove(FILE, { force: true })));
      await setWorkflows(previous);
    }
  },
);
