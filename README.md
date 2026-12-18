# undervoke-provider-slots

A Pi extension and OpenCode plugin that register additional providers and select one by remaining quota.

Each session stays on the provider it was first given. A new session goes to the candidate with the most remaining quota for the time left until its reset, skipping candidates below a configured floor and rotating on ties. One host-independent core holds this policy; the Pi extension and the OpenCode plugin only connect it to each host. Credentials stay in each host's own store.

Independent, unofficial project, not affiliated with Pi, OpenCode, or any model provider.

Built for personal use. Licensed under the [MIT License](LICENSE).
