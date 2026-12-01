import { test, WEB } from "./t3.ts";
import { workflowSaveScenario } from "./workflow-save-scenario.ts";

test(
  "A late workflow disk update preserves the save refusal after undo",
  WEB,
  workflowSaveScenario("disk update after refusal"),
);
