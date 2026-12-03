import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Project import finds Pi history when the session directory is a file URL",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projects = yield* fs.makeTempDirectoryScoped({ prefix: "pi-import-" });
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        for (const [id, title, fileUrl] of [
          ["pi-file-url", "Pi URL project", true],
          ["pi-file-url-control", "Pi control project", false],
        ] as const) {
          const project = path.join(projects, title);
          const dir = path.join(projects, id + "-history ");
          yield* fs.makeDirectory(project);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "session.jsonl"),
            [
              { type: "session", version: 3, id, timestamp, cwd: project },
              {
                type: "message",
                id: "prompt",
                parentId: null,
                timestamp,
                message: { role: "user", content: "Review this project" },
              },
              {
                type: "message",
                id: "response",
                parentId: "prompt",
                timestamp,
                message: { role: "assistant", content: [{ type: "text", text: "Reviewed." }] },
              },
            ]
              .map((entry) => JSON.stringify(entry))
              .join("\n") + "\n",
          );
          yield* Effect.addFinalizer(() =>
            client["server.updateSettings"]({
              patch: {},
              providerInstanceMutation: {
                operation: "remove",
                instanceId: ProviderInstanceId.make(id),
              },
            }).pipe(Effect.ignore),
          );
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: ProviderInstanceId.make(id),
              instance: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
                usageAccess: "denied",
                config: { binaryPath: path.join(T3_HOME, "bin", "no-model") },
                environment: [
                  {
                    name: "PI_CODING_AGENT_SESSION_DIR",
                    value: fileUrl ? (yield* path.toFileUrl(dir)).href : dir,
                    sensitive: false,
                  },
                ],
              },
            },
          });
        }

        const environment = yield* environmentId(app.baseUrl ?? "");
        yield* Effect.promise(async () => {
          await t3.open("/welcome#projects:" + environment);
          await screen.getByRole("button", /^Other folders/).tap();
          await screen.getByText("Pi control project", { exact: true }).waitFor();
          await app.screenshot("projects-from-pi-history");
          await expect(screen.getByText("Pi URL project", { exact: true })).toBeVisible();
        });
      }).pipe(Effect.scoped),
    );
  },
);
