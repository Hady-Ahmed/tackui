import { sampleQuestions, type SampleQuestion, type SampleQuestionId } from "./sample-shop";

export type DemoPanel = "chat" | "mission" | "builder" | "catalog";

export type DemoLocation =
  | { panel: "chat"; example?: SampleQuestion }
  | { panel: Exclude<DemoPanel, "chat">; example?: undefined };

export function getDemoLocation({ view, example }: Record<string, string | string[] | undefined>): DemoLocation {
  if (view === "mission" || view === "builder" || view === "catalog") return { panel: view };
  return { panel: "chat", example: sampleQuestions.find((question) => question.id === example) };
}

export function demoPanelHref(panel: DemoPanel) {
  return panel === "chat" ? "/demo" : `/demo?view=${panel}`;
}

export function demoChatHref(example: SampleQuestionId) {
  return `/demo?example=${example}`;
}
