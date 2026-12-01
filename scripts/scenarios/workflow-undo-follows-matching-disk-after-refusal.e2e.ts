import { test, WEB } from "./t3.ts";
import { workflowSaveScenario } from "./workflow-save-scenario.ts";

test(
  "Undo after refusal follows the disk even when it matched the pending draft",
  WEB,
  workflowSaveScenario("matching the pending draft"),
);
