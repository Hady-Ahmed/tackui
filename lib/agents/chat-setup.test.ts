import { expect, it } from "vitest";
import { chatSetupActions, setupChatReturn } from "./chat-setup";

it("uses the provider and blocker kind, regardless of message wording", () => {
  expect(chatSetupActions({ blockers: [
    { kind: "secret", provider: "openai" },
    { kind: "secret", provider: "openai" },
    { kind: "connection", provider: "etsy", stage: "app_credentials" },
    { kind: "connection", provider: "unsupported" },
    { kind: "tool", provider: "irrelevant" },
    { kind: "connection", provider: "bad#route", stage: "oauth" },
  ] })).toEqual([
    { page: "/app/credentials", provider: "openai", label: "Add OpenAI key" },
    { page: "/app/connections", provider: "etsy", label: "Connect Etsy" },
  ]);
});

it("accepts only a local conversation for a setup return", () => {
  const param = (value: string) => new URLSearchParams({ return_to: value }).toString();
  expect(setupChatReturn(param("/app?agent=a&thread=t"))).toBe("/app?agent=a&thread=t");
  expect(setupChatReturn(param("//example.com/app?agent=a&thread=t"))).toBeUndefined();
  expect(setupChatReturn(param("/app?mission=m1"))).toBeUndefined();
});
