/// <reference lib="dom" />
import type { IssueDetail, IssueRef } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeSqlite from "node:sqlite";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const DEFINITION = `export default T3.workflow("release-notes", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* T3.subject("https://github.com/example/demo/issues/42");
    return "Notes checked";
  }));
`;

test(
  "An issue opens a workflow run older than the recent-runs list",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(`${T3_HOME}/workflows/release-notes.ts`, DEFINITION);
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Effect.scoped),
    );
    await runPromise(
      makeState(T3_HOME).cli(["workflow", "start", "release-notes", "--key", "draft", "--json"]),
    );

    // Seed a completed backlog on the isolated scenario server. The linked run was started normally.
    {
      using db = new NodeSqlite.DatabaseSync(`${T3_HOME}/userdata/statev2.sqlite`);
      const now = DateTime.formatIso(await runPromise(DateTime.now));
      db.prepare(`
        WITH RECURSIVE recent(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM recent WHERE n < 500)
        INSERT INTO workflow_runs (
          run_id, workflow, version, engine_tag, idempotency_key, title, status,
          started_at, updated_at, ended_at
        )
        SELECT 'later-' || n, 'release-notes', 1, 'release-notes', 'later-' || n,
          'Later run ' || n, 'completed', ?, ?, ?
        FROM recent WHERE true
        ON CONFLICT (workflow, idempotency_key) DO NOTHING
      `).run(now, now, now);
    }
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
          typeof data === "string" ? JSON.parse(data) : null;
        if (request?._tag !== "Request" || request.tag !== "issues.detail")
          return send.call(this, data);
        const reply = (exit: unknown) =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
            }),
          );
        const { projectId, tracker, scope, key } = request.payload;
        const detail: IssueDetail = {
          projectId,
          tracker,
          scope,
          key,
          host: "github.com",
          displayKey: "#42",
          projectTitle: "demo",
          title: "Publish the release notes",
          body: "Check the release notes.",
          url: "https://github.com/example/demo/issues/42",
          author: null,
          state: { category: "open", name: "Open" },
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          closedAt: null,
          assignees: [],
          labels: [],
          commentCount: 0,
          writable: false,
          capabilities: {
            create: false,
            edit: false,
            comment: false,
            labels: false,
            assignees: false,
            reactions: false,
            templates: false,
            linkedPullRequests: false,
            events: false,
            search: true,
          },
          viewerPermissions: {
            setState: false,
            comment: false,
            edit: false,
            assignees: false,
            labels: false,
          },
          states: [],
          viewer: null,
          comments: [],
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        };
        queueMicrotask(() => reply({ _tag: "Success", value: detail }));
      };
    });

    await t3.open("/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42");
    await screen.getByText("Publish the release notes", { exact: true }).waitFor();

    await screen.getByRole("link", /release-notes draft/).tap();
    const details = screen.getByRole("heading", "release-notes draft", { exact: true });
    await screen.getByRole("navigation", "Workflow runs", { exact: true }).waitFor();
    await app.screenshot("older-run-opened-from-issue");
    await expect(details).toBeVisible();
  },
);
