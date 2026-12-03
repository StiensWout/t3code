import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const settingsJson = (sessionDir: string) => JSON.stringify({ sessionDir });

test(
  "Usage includes Pi history from the directory in Pi settings",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const agentDir = path.join(T3_HOME, "pi-agent");
        const sessionDir = path.join(T3_HOME, "pi-history");
        yield* fs.makeDirectory(agentDir, { recursive: true });
        yield* fs.makeDirectory(sessionDir, { recursive: true });
        yield* fs.writeFileString(path.join(agentDir, "settings.json"), settingsJson(sessionDir));

        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const entries = [
          { type: "session", version: 3, id: "pi-demo", timestamp, cwd: project },
          {
            type: "message",
            id: "abc12345",
            parentId: null,
            timestamp,
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-5",
              content: [{ type: "text", text: "Pi demo reply" }],
              usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
            },
          },
        ];
        yield* fs.writeFileString(
          path.join(sessionDir, "pi-demo.jsonl"),
          entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        );

        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("pi"),
            instance: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              usageAccess: "allowed",
              config: { binaryPath: path.join(T3_HOME, "bin", "no-model") },
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
            },
          },
        });
      }).pipe(Effect.scoped),
    );

    await t3.open("/usage");
    const usage = screen.getByRole("dialog", "Usage");
    await usage.getByRole("button", "Tokens", { exact: true }).click();
    await usage.getByRole("button", "Model", { exact: true }).click();
    await usage.getByRole("columnheader", "Model").waitFor();
    try {
      await expect(usage.getByRole("button", "anthropic/claude-sonnet-5")).toHaveCount(1);
    } finally {
      await app.screenshot("pi-usage");
    }
  },
);
