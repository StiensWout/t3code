import { test, WEB } from "./t3.ts";
import { workflowSaveScenario } from "./workflow-save-scenario.ts";

test(
  "Undo before refusal follows the disk even when it matched the pending draft",
  WEB,
  workflowSaveScenario("undo before refusal"),
);
