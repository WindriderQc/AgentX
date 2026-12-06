import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { reviewTool } from "./review-tool.js";

export default definePluginEntry({
  id: "codex-review",
  name: "Codex Public Review",
  description: "Start and follow an admitted public pull request review in Codex.",
  register(api) {
    api.registerTool(context => reviewTool(api.pluginConfig, context), {
      name: "codex_review",
      optional: true,
    });
  },
});
