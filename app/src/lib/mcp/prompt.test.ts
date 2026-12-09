import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mcpAgentPrompt } from './prompt.ts';

describe('MCP agent prompt', () => {
    it('covers mailbox and message management', () => {
        const url = 'http://localhost:4321/mcp';
        const prompt = mcpAgentPrompt(url);
        assert.equal(
            prompt,
            `Use the Fake Mail MCP at ${url} (Streamable HTTP) to list, create, and delete my mailboxes, and update their aliases. List my messages, read their bodies, mark them as read or unread, and delete them.`,
        );
        assert.equal(prompt.split(url).length - 1, 1);
        assert.doesNotMatch(
            prompt,
            /sign in|log in|login|clerk|oauth|browser|approve|WWW-Authenticate|protected-resource|JSON-RPC|cookie|dashboard MCP/i,
        );
    });
});
