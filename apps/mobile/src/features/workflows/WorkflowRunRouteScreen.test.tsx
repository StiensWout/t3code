import { expect, it } from "@effect/vitest";
import { EnvironmentId, IssueTrackerKind, ProjectId, type WorkflowRun } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

import { WorkflowRunRouteScreen, type WorkflowRunParams } from "./WorkflowRunRouteScreen";
import { WorkflowRunsAbout } from "./WorkflowRunsAbout";

const navigation = vi.hoisted(() => ({
  dispatch: vi.fn<(action: { name: string; params: WorkflowRunParams }) => void>(),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: WorkflowRunParams) => ({ name, params }) },
  useNavigation: () => navigation,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => false }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("gt-react-native", () => ({
  T: ({ children }: { children: ReactNode }) => children,
  Var: ({ children }: { children: ReactNode }) => children,
  useGT: () => (text: string) => text,
  useMessages: () => (text: string) => text,
}));
vi.mock("react-native", () => ({
  Pressable: (props: { children: ReactNode; onPress?: () => void }) => (
    <button onClick={props.onPress}>{props.children}</button>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { title: string; detail: string }) => (
    <p>
      {props.title} {props.detail}
    </p>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/RelativeTime", () => ({ RelativeTime: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../pull-requests/PullRequestSectionHeading", () => ({
  PullRequestSectionHeading: () => null,
}));
vi.mock("./WorkflowsScreen", () => ({ WORKFLOW_TONE_CLASS: {}, WorkflowChip: () => null }));
vi.mock("./WorkflowStepCard", () => ({
  Card: () => null,
  Facts: () => null,
  useWorkflowThreadOpener: () => null,
  workflowRunFeedOf: () => [],
}));
vi.mock("./WorkflowSubject", () => ({ useWorkflowSubjectOpener: () => () => null }));
vi.mock("./WorkflowTimeline", () => ({ WorkflowTimeline: () => null }));
vi.mock("../../state/session", () => ({ useEnvironmentSessionId: () => null }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => new Map([["laptop", { settings: { workflowsEnabled: true } }]]),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    workflowsLive: (target: { environmentId: string }) => [target.environmentId, "live"],
    workflowRunsAbout: (target: { environmentId: string }) => [target.environmentId, "about"],
    workflowRun: (target: { environmentId: string; input: { runId: string } }) => [
      target.environmentId,
      target.input.runId,
    ],
    cancelWorkflowRun: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: [string, string] | null) => {
    const answer = query?.[0] === "laptop" ? answers.get(query[1]) : undefined;
    return {
      data: typeof answer === "string" ? null : (answer ?? null),
      error: typeof answer === "string" ? answer : null,
    };
  },
}));

const run: WorkflowRun = {
  runId: "older",
  workflow: "release",
  title: "Older release",
  version: 1,
  status: "completed",
  detail: null,
  result: "Notes checked",
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:01Z",
  endedAt: "2026-11-01T00:00:01Z",
};
const answers = new Map<string, unknown>([
  ["live", { runs: [], workflows: [], questions: [] }],
  ["about", { runs: [run], questions: [] }],
]);

it("opens a run from an issue after it falls out of the recent list", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <WorkflowRunsAbout
          environmentId={EnvironmentId.make("laptop")}
          item={{
            subject: "https://github.com/example/demo/issues/42",
            issue: {
              projectId: ProjectId.make("demo"),
              tracker: IssueTrackerKind.make("github"),
              scope: "example/demo",
              key: "42",
            },
          }}
        />,
      ),
    );
    act(() => container.querySelector("button")?.click());
    const action = navigation.dispatch.mock.calls[0]?.[0];
    expect(action).toEqual({
      name: "WorkflowRun",
      params: { environmentId: "laptop", runId: "older" },
    });
    if (action === undefined) throw new Error("The issue did not open a run.");
    const renderRun = () =>
      act(() => root.render(<WorkflowRunRouteScreen route={{ params: action.params }} />));
    renderRun();
    expect(container.textContent).toContain("Loading the run…");
    answers.set(run.runId, "The server did not answer.");
    renderRun();
    expect(container.textContent).toContain("The server did not answer.");
    answers.set(run.runId, { run, steps: [], references: [] });
    renderRun();
    expect(container.textContent).toContain("Older release");
    expect(container.textContent).toContain("Notes checked");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
