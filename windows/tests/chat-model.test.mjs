import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
import { Bridge } from "../src/core/bridge.ts";
import { DEFAULT_SETTINGS } from "../src/core/state.ts";
import { chatModelControl } from "../src/settings/chat-model.ts";

installFakeDom();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the provider and its model are picked in Settings", async (t) => {
  const asked = [];
  t.mock.method(Bridge, "chatModels", async (id) => {
    asked.push(id);
    return [{ id: "gpt-a", label: "A" }, { id: "gpt-b-mini", label: "B" }];
  });
  let settings = { ...DEFAULT_SETTINGS };
  const control = chatModelControl(() => settings, async (next) => { settings = next; });
  const [provider, model] = control.element.find("select");
  assert.equal(provider.value, "anthropic");
  assert.equal(model.hidden, true);
  assert.deepEqual(asked, [], "nothing is asked for Claude: its model has a row of its own");

  provider.value = "openai";
  provider.fire("change");
  await flush();
  assert.equal(settings.chatProvider, "openai");
  assert.equal(settings.chatModels.openai, "gpt-b-mini", "a default the account lacks is replaced");
  assert.deepEqual(asked, ["openai"]);

  model.value = "gpt-a";
  model.fire("change");
  await flush();
  assert.equal(settings.chatModels.openai, "gpt-a");
});

test("a provider that does not answer says why and keeps the choice", async (t) => {
  t.mock.method(Bridge, "chatModels", async () => { throw new Error("no key"); });
  let settings = { ...DEFAULT_SETTINGS, chatProvider: "google", chatModels: { google: "gemini-x" } };
  const control = chatModelControl(() => settings, async (next) => { settings = next; });
  await flush();
  assert.equal(control.element.find("select")[1].value, "gemini-x");
  assert.ok(control.element.textContent.includes("no key"));
});
