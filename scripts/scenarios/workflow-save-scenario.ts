/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, type test } from "./t3.ts";

const FILE = `${T3_HOME}/workflows/notes.ts`;
const definition = (
  comment: string,
) => `export default T3.workflow("notes", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () { return "Done"; }));
// ${comment}
`;

export function workflowSaveScenario(
  timing: "undo before refusal" | "undo after refusal" | "disk update after refusal",
): NonNullable<Parameters<typeof test>[2]> {
  return async ({ t3, app, browser, screen }) => {
    const matchingDisk = timing !== "disk update after refusal";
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
    const write = (comment: string) =>
      runPromise(FileSystem.FileSystem.use((fs) => fs.writeFileString(FILE, definition(comment))));
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true }),
      ),
    );
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(FILE, definition("Original notes").replace("\n", "\r\n")),
      ),
    );
    const previous = await setWorkflows(true);
    try {
      await browser.addInitScript(() => {
        // Hold the real save until the scenario releases it.
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (typeof data !== "string" || !data.includes('"workflows.saveDefinition"')) {
            return send.call(this, data);
          }
          document.addEventListener("release-workflow-save", () => send.call(this, data), {
            once: true,
          });
          const { payload } = JSON.parse(data) as { payload: { source: string } };
          document.documentElement.dataset.workflowSaveSource = payload.source;
          document.documentElement.dataset.workflowSave = "pending";
        };
      });
      await t3.open("/workflows?definitions=true&file=notes.ts");
      const editor = browser.locator('[contenteditable="true"]');
      await editor.waitFor();
      await browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const input = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
          if (!input) continue;
          input.focus();
          const range = document.createRange();
          range.selectNodeContents(input.querySelector("[data-line]") ?? input);
          range.collapse(true);
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          break;
        }
        return null;
      });
      await browser.keyboard.type(")");
      await screen.getByText("Unsaved changes", { exact: true }).waitFor();
      const editorText = () =>
        browser.evaluate(() => {
          for (const host of document.querySelectorAll("*")) {
            const content = host.shadowRoot?.querySelector("[data-content]");
            if (content) return content.textContent ?? "";
          }
          return "";
        });
      if (!(await editorText()).includes(")export default")) {
        throw new Error("The draft did not contain the invalid edit.");
      }
      await screen.getByRole("button", "Save", { exact: true }).click();
      await browser.locator('html[data-workflow-save="pending"]').waitFor();

      const diskWarning = screen.getByText("The file changed on disk while you were editing.", {
        exact: false,
      });
      const diskProblem = screen.getByText(
        "The file on disk does not load. The last version that did keeps running.",
        { exact: true },
      );
      if (matchingDisk) {
        const submitted = await browser.evaluate(
          () => document.documentElement.dataset.workflowSaveSource ?? "",
        );
        expect(submitted).toContain(")export default");
        await runPromise(FileSystem.FileSystem.use((fs) => fs.writeFileString(FILE, submitted)));
        await diskProblem.waitFor();
        await diskWarning.waitFor({ state: "hidden" });
      }
      const undo = async () => {
        await browser.evaluate(() => {
          for (const host of document.querySelectorAll("*")) {
            const input = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
            if (input) {
              input.focus();
              break;
            }
          }
          return null;
        });
        await browser.keyboard.press("ControlOrMeta+z");
      };
      if (timing !== "undo after refusal") {
        await undo();
        await editor.filter({ hasNotText: ")export default" }).waitFor({ timeout: 5000 });
      }
      await browser.evaluate(() => document.dispatchEvent(new Event("release-workflow-save")));
      const refusal = screen.getByText("Not saved. Nothing changed on the server.", {
        exact: true,
      });
      await refusal.waitFor();

      const errorMarker = browser.locator("[data-marker-error]").first();
      if (timing === "disk update after refusal") {
        await expect(errorMarker).toBeHidden();
        await write("Notes updated on disk");
      } else if (timing === "undo after refusal") {
        await expect(diskWarning).toBeVisible();
        await expect(errorMarker).toBeVisible();
        await undo();
      }
      await expect
        .poll(editorText, { timeout: 5000 })
        .toContain(matchingDisk ? ")export default" : "Notes updated on disk");
      await diskWarning.waitFor({ state: "hidden" });
      await expect(refusal).toBeVisible();
      await expect(errorMarker).toBeHidden();
      if (matchingDisk) await diskProblem.waitFor();
    } finally {
      await runPromise(FileSystem.FileSystem.use((fs) => fs.remove(FILE, { force: true })));
      await setWorkflows(previous);
    }
  };
}
