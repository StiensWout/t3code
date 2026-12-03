import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { resolvePiSessionsDir } from "./usage.ts";

const home = "/home/pi";

describe("resolvePiSessionsDir", () => {
  it.effect("reads directory settings the way Pi does", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cases: ReadonlyArray<readonly [NodeJS.ProcessEnv, string]> = [
        [{}, "/home/pi/.pi/agent/sessions"],
        [{ PI_CODING_AGENT_SESSION_DIR: "/tmp/pi-history " }, "/tmp/pi-history "],
        [{ PI_CODING_AGENT_SESSION_DIR: "~/pi-history" }, "/home/pi/pi-history"],
        [{ PI_CODING_AGENT_SESSION_DIR: "file:///tmp/pi-history%20" }, "/tmp/pi-history "],
        [{ PI_CODING_AGENT_DIR: "file:///tmp/pi%20agent" }, "/tmp/pi agent/sessions"],
      ];
      for (const [environment, expected] of cases) {
        assert.strictEqual(resolvePiSessionsDir(environment, home, path), expected);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
