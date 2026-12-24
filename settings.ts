import { admin, obj } from "@earendil-works/pi-roam/v1";
import { dictatePlugin } from "./plugin.ts";

export const messages = dictatePlugin.messages({ en: { settings: "Dictate" } });

export const DictateSettingsKind = dictatePlugin.thing("settings", {
  version: 1,
  seed: { name: "Dictate", input: {} },
  input: obj({}),
  ticks: { view: { label: messages.message("settings"), atLeast: admin, for: "people", gives: [] } },
});
