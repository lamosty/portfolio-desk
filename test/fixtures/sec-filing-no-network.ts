// Loaded before the MCP server: any accidental fixture cache miss must fail offline.
globalThis.fetch = (async () => { throw new Error("Network is forbidden in the synthetic SEC filing test"); }) as unknown as typeof fetch;
