/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const FILE = `${T3_HOME}/workflows/notes.ts`;
const definition = (
  comment: string,
) => `export default T3.workflow("notes", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () { return "Done"; }));
// ${comment}
`;

for (const timing of ["matching the pending draft", "after refusal"] as const) {
  test(
    `Undoing a pending edit follows a disk update ${timing}`,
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
      const write = (comment: string) =>
        runPromise(
          FileSystem.FileSystem.use((fs) => fs.writeFileString(FILE, definition(comment))),
        );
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
          // Hold the real request until the editor has seen the external write and undone the draft.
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
        if (timing === "matching the pending draft") {
          const submitted = await browser.evaluate(
            () => document.documentElement.dataset.workflowSaveSource ?? "",
          );
          expect(submitted).toContain(")export default");
          await runPromise(FileSystem.FileSystem.use((fs) => fs.writeFileString(FILE, submitted)));
          await diskProblem.waitFor();
          await diskWarning.waitFor({ state: "hidden" });
        }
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
        await editor.filter({ hasNotText: ")export default" }).waitFor({ timeout: 5000 });
        await browser.evaluate(() => document.dispatchEvent(new Event("release-workflow-save")));
        await screen
          .getByText("Not saved. Nothing changed on the server.", { exact: true })
          .waitFor();

        if (timing === "after refusal") await write("Notes updated on disk");
        await expect
          .poll(editorText, { timeout: 5000 })
          .toContain(
            timing === "matching the pending draft" ? ")export default" : "Notes updated on disk",
          );
        await diskWarning.waitFor({ state: "hidden" });
        if (timing === "matching the pending draft") await diskProblem.waitFor();
      } finally {
        await runPromise(FileSystem.FileSystem.use((fs) => fs.remove(FILE, { force: true })));
        await setWorkflows(previous);
      }
    },
  );
}
