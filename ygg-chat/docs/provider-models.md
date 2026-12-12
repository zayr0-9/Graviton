# Provider models

Graviton creates an empty model overrides file at host startup if it’s missing, without overwriting existing edits. Open **Settings → Provider models → Open model overrides** to edit it in your default editor. This also recreates the file if you deleted it since startup. Save your edits, then click **Reload models**. Connected browsers can reload the same catalog; edit the file on the machine running the Graviton host.

The file is `<host data directory>/.ygg/provider-models.json`. The desktop host uses Electron’s user-data directory; the standalone host uses `YGG_DATA_DIR`. The bundled catalog is [providerModels.defaults.json](../client/ygg-chat-r/server/providerModels.defaults.json). Don’t edit the app bundle: your file holds only overrides, so untouched models still receive catalog updates.

```json
{
  "version": 1,
  "providers": {
    "openaichatgpt": {
      "models": [
        { "id": "gpt-6-sol", "label": "Workhorse" },
        { "id": "gpt-example", "label": "My model" }
      ],
      "hidden": ["gpt-6-luna"],
      "defaultModel": "gpt-6-sol"
    }
  }
}
```

- Supported provider keys: `openaichatgpt`, `zai`, `deepseek`, and `bedrock`. OpenRouter BYOK and LM Studio still discover models live; Claude Code keeps its native model choices.
- `models` adds IDs or changes the `label` and optional `description` on an existing ID. Use the provider’s exact model ID (`gpt-example` above is only a placeholder). Adding an ID doesn’t verify that your provider or account can use it. Labels don’t change the ID sent to the provider.
- `hidden` removes IDs from the picker. `defaultModel` must be visible. If omitted, the first visible model is the fallback for the picker; existing explicit selections are not replaced. Hiding a saved branch’s model doesn’t rewrite that branch: choose another model before sending from the composer. This is a catalog setting, not an inference allowlist; explicit API requests and independent automation defaults are unchanged.
- Invalid edits leave the last valid catalog active (or bundled defaults after a host restart). Reload reports the validation error. Rename/remove the file or set `providers` to `{}` to restore bundled defaults. Don’t put API keys, URLs, or credentials in this file.
