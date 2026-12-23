# provider-slots

A Pi extension and an OpenCode plugin that pick one of a provider's accounts per session by remaining quota.

Each session stays on the account it was given until it goes an hour without a model call or the provider rejects that account, which the session then skips for the hour. A new or idle session goes to the account with the most long-window quota left for the time until that window resets, skipping accounts whose five-hour or weekly window is at or below a fixed floor. A host-independent core reads quota and ranks accounts; the Pi extension and the OpenCode plugin keep each session on its account. Credentials stay in the host's own store.

## Pi

```sh
pi install git:github.com/undervoke/provider-slots
```

Covers `openai-codex`, `opencode-go`, and `commandcode` when a Command Code provider is installed or defined in `models.json`. The canonical provider is the first slot; each extra slot is a provider id such as `openai-codex02` that holds only a login.

- `/login` lists each provider's next empty slot. Once it is signed in, `/slots add <provider>` lists another in the same session.
- `/logout` removes a slot: pick it from the list.
- `/slots` shows each slot's quota and the slot the current session uses.

## OpenCode

```sh
opencode plugin add github:undervoke/provider-slots
```

Covers `openai` connections signed in with Codex (browser or device code), and API keys of `opencode-go` and of `commandcode` when a Command Code provider is installed. Each account is a connection added with `/connect` or `opencode auth login`. Sessions are routed only while the active connection is one of these, since OpenCode sets the endpoint and model list from it.

- `/slots` shows each connection's quota and the one the current session uses, as an error notice: OpenCode shows a plugin command's output no other way.

Independent, unofficial project, not affiliated with Pi, OpenCode, or any model provider.

Built for personal use. Licensed under the [MIT License](LICENSE).
