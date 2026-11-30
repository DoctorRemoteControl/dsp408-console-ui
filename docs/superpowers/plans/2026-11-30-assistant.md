# DSP408 assistant implementation plan

The shared console will expose device status, crossover reads and reviewed crossover proposals through one versioned tool catalogue. OpenAI function calls and local MCP clients use the same device operations. Device transports, link rules, write rights and readback stay with the selected host.

- Implement the catalogue and inject the existing read, checked write and serialization functions into a DOM-independent tool handler. Exercise capability restrictions, target changes, stale revisions and DSP acknowledgement.
- Add opt-in pairing and chat in German and English, with local review of proposed changes. Verify it with a browser and a fake provider.
- Add a user-owned companion with authenticated session dispatch and a server-side Responses API client. Verify origin checks, session expiry, concurrent requests and secret handling.
- Serve the catalogue over MCP stdio using the official SDK. Exercise discovery and device reads through a paired console and the Python host without a browser.
- Check packaged entry points and both browser policies. Verify all four pinned exports and the host suites. Inspect staged changes for credentials before local commits.
