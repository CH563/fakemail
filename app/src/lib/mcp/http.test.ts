import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PRODUCTION_MCP_RESOURCE_URL, normalizeResourceUrl, resolveMcpResourceUrl } from './resource.ts';
import type { MailDb } from './mail.ts';
import { hashMcpToken } from './token.ts';

const oauthToken = 'oat_fake_access_token_for_tests';
const oauthUserId = 'user_oauth_mutation_owner';
let oauthVerifications = 0;

// The Clerk SDK captures fetch at import time. Keep its verification calls offline.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/oauth_applications/access_tokens/verify');
    assert.equal(request.method, 'POST');
    assert.deepEqual(await request.json(), { access_token: oauthToken });
    oauthVerifications++;
    return Response.json({
        object: 'clerk_idp_oauth_access_token',
        id: 'oat_test_id',
        client_id: 'client_test',
        type: 'oauth_token',
        subject: oauthUserId,
        scopes: ['profile'],
        expired: false,
        revoked: false,
        aud: [PRODUCTION_MCP_RESOURCE_URL],
    });
};
const {
    AUTHORIZATION_SERVER_PATH, PROTECTED_RESOURCE_PATH, PROTECTED_RESOURCE_ROOT_PATH, handleMcpHttp, isProductMcpPath,
} = await import('./http.ts').finally(() => { globalThis.fetch = originalFetch; });

const db: MailDb = {
    prepare() {
        return {
            bind() {
                return { async run() { return { results: [] }; } };
            },
        };
    },
    async batch() {
        return [];
    },
};

const env = {
    MAIL_DB: db,
    CLERK_SECRET_KEY: 'sk_test_fake_secret_for_unit_tests',
    PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_ZmFrZS1jbGVyay5leGFtcGxlLnRlc3Qk',
};

const mutationToolInputs = {
    update_mailbox_alias: { id: 11, alias: 'Updated delivery notes' },
    set_message_read_status: { message_id: 'message-owned', is_read: true },
    delete_message: { message_id: 'message-owned' },
};

function mcpRequest(method: string, body?: unknown, path = '/mcp', token?: string) {
    return new Request(`https://mail.fakeact.fun${path}`, {
        method,
        headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

function toolRequest(name: string, args: Record<string, unknown>, token?: string) {
    return mcpRequest('POST', {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name, arguments: args },
    }, '/mcp', token);
}

async function readRpc(response: Response): Promise<unknown> {
    const text = await response.text();
    const dataLines = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
    const payload = dataLines.length ? dataLines[dataLines.length - 1] : text;
    return JSON.parse(payload);
}

describe('MCP resource URL', () => {
    it('defaults to the public product endpoint', () => {
        assert.equal(resolveMcpResourceUrl(undefined), PRODUCTION_MCP_RESOURCE_URL);
        assert.equal(resolveMcpResourceUrl({}), PRODUCTION_MCP_RESOURCE_URL);
    });

    it('accepts a loopback override and rejects non-http URLs', () => {
        assert.equal(resolveMcpResourceUrl({ MCP_RESOURCE_URL: 'http://localhost:4321/mcp/' }), 'http://localhost:4321/mcp');
        assert.equal(normalizeResourceUrl('javascript:alert(1)'), undefined);
        assert.equal(resolveMcpResourceUrl({ MCP_RESOURCE_URL: 'http://mail.fakeact.fun/mcp' }), PRODUCTION_MCP_RESOURCE_URL);
    });
});

describe('product MCP HTTP', () => {
    it('recognizes only the product MCP paths', () => {
        assert.equal(isProductMcpPath('/mcp'), true);
        assert.equal(isProductMcpPath('/mcp/'), true);
        assert.equal(isProductMcpPath(PROTECTED_RESOURCE_PATH), true);
        assert.equal(isProductMcpPath(PROTECTED_RESOURCE_ROOT_PATH), true);
        assert.equal(isProductMcpPath(AUTHORIZATION_SERVER_PATH), true);
        assert.equal(isProductMcpPath('/api/get'), false);
        assert.equal(isProductMcpPath('/api/getMails'), false);
    });

    it('lists every mailbox and message tool and their schemas without a token', async () => {
        const response = await handleMcpHttp(mcpRequest('POST', {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: {},
        }), env);
        assert.equal(response.status, 200);
        const body = await readRpc(response) as {
            result?: {
                tools?: {
                    name: string;
                    inputSchema?: { properties?: Record<string, { type?: string }> };
                    outputSchema?: { type?: string };
                }[];
            };
        };
        const tools = body.result?.tools ?? [];
        const names = tools.map((tool) => tool.name).sort();
        assert.deepEqual(names, [
            'create_mailbox', 'delete_mailbox', 'delete_message', 'get_message',
            'list_mailboxes', 'list_messages', 'set_message_read_status', 'update_mailbox_alias',
            'wait_for_message',
        ]);
        for (const tool of tools) {
            assert.equal(tool.outputSchema?.type, 'object', tool.name);
        }
        const create = tools.find((tool) => tool.name === 'create_mailbox');
        const remove = tools.find((tool) => tool.name === 'delete_mailbox');
        assert.deepEqual(Object.keys(create?.inputSchema?.properties ?? {}).sort(), ['alias']);
        assert.deepEqual(Object.keys(remove?.inputSchema?.properties ?? {}).sort(), ['id']);
        for (const [name, args] of Object.entries(mutationToolInputs)) {
            const properties = tools.find((tool) => tool.name === name)?.inputSchema?.properties;
            assert.deepEqual(Object.keys(properties ?? {}).sort(), Object.keys(args).sort(), name);
        }
        const read = tools.find((tool) => tool.name === 'set_message_read_status');
        assert.equal(read?.inputSchema?.properties?.is_read?.type, 'boolean');
        const wait = tools.find((tool) => tool.name === 'wait_for_message');
        assert.deepEqual(Object.keys(wait?.inputSchema?.properties ?? {}).sort(), ['id', 'since', 'timeout_ms']);
        const timeout = wait?.inputSchema?.properties?.timeout_ms as { type?: string; maximum?: number } | undefined;
        assert.equal(timeout?.type, 'integer');
        assert.equal(timeout?.maximum, 300_000);
        const waitOutput = wait?.outputSchema as { required?: string[]; properties?: Record<string, unknown> } | undefined;
        assert.deepEqual(Object.keys(waitOutput?.properties ?? {}).sort(), [
            'mailbox_id', 'message', 'since', 'timed_out', 'verification',
        ]);
        assert.deepEqual([...(waitOutput?.required ?? [])].sort(), ['mailbox_id', 'since', 'timed_out']);
    });

    it('challenges create_mailbox and delete_mailbox when there is no Clerk token', async () => {
        for (const name of ['create_mailbox', 'delete_mailbox']) {
            const response = await handleMcpHttp(mcpRequest('POST', {
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: { name, arguments: name === 'delete_mailbox' ? { id: 1 } : {} },
            }), env);
            assert.equal(response.status, 401);
            assert.equal(
                response.headers.get('www-authenticate'),
                'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", scope="profile"',
            );
        }
    });

    it('requires valid authentication for each mailbox and message mutation tool', async () => {
        for (const [name, args] of Object.entries(mutationToolInputs)) {
            const missing = await handleMcpHttp(toolRequest(name, args), env);
            assert.equal(missing.status, 401, name);
            assert.equal(
                missing.headers.get('www-authenticate'),
                'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", scope="profile"',
                name,
            );

            const invalid = await handleMcpHttp(toolRequest(name, args, 'fm_invalid_token_for_tests_1234567890'), { MAIL_DB: db });
            assert.equal(invalid.status, 401, name);
            assert.equal(
                invalid.headers.get('www-authenticate'),
                'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", error="invalid_token", scope="profile"',
                name,
            );
        }
    });

    it('challenges a tool call that has no Clerk token', async () => {
        const response = await handleMcpHttp(mcpRequest('POST', {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'list_mailboxes', arguments: {} },
        }), env);
        assert.equal(response.status, 401);
        const challenge = response.headers.get('www-authenticate') ?? '';
        assert.equal(
            challenge,
            'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", scope="profile"',
        );
        const body = await response.text();
        assert.doesNotMatch(body, /example\.test|Fake sample|body_text/);
    });

    it('challenges an unauthenticated GET with the same Bearer header as tools/call', async () => {
        const getResponse = await handleMcpHttp(mcpRequest('GET'), env);
        const postResponse = await handleMcpHttp(mcpRequest('POST', {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'list_mailboxes', arguments: {} },
        }), env);
        assert.equal(getResponse.status, 401);
        assert.equal(postResponse.status, 401);
        const challenge = getResponse.headers.get('www-authenticate');
        assert.equal(challenge, postResponse.headers.get('www-authenticate'));
        assert.equal(
            challenge,
            'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", scope="profile"',
        );
        assert.equal(getResponse.headers.get('allow'), null);
        const body = await getResponse.json() as { error?: string };
        assert.equal(body.error, 'Unauthorized');
    });

    it('uses MCP_RESOURCE_URL in the unauthenticated GET challenge', async () => {
        const localEnv = { ...env, MCP_RESOURCE_URL: 'http://localhost:4321/mcp/' };
        const getResponse = await handleMcpHttp(mcpRequest('GET'), localEnv);
        const postResponse = await handleMcpHttp(mcpRequest('POST', {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'list_messages', arguments: { id: 1 } },
        }), localEnv);
        assert.equal(getResponse.status, 401);
        const challenge = getResponse.headers.get('www-authenticate');
        assert.equal(challenge, postResponse.headers.get('www-authenticate'));
        assert.equal(
            challenge,
            'Bearer resource_metadata="http://localhost:4321/.well-known/oauth-protected-resource/mcp", scope="profile"',
        );
    });

    it('sends a bearer GET through Clerk auth instead of the missing-token challenge', async () => {
        const response = await handleMcpHttp(new Request('https://mail.fakeact.fun/mcp', {
            method: 'GET',
            headers: {
                authorization: 'Bearer not-a-jwt',
                accept: 'application/json, text/event-stream',
            },
        }), env);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('allow'), null);
        assert.equal(
            response.headers.get('www-authenticate'),
            'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", error="invalid_token", scope="profile"',
        );
    });

    it('leaves CORS preflight on /mcp open', async () => {
        const response = await handleMcpHttp(new Request('https://mail.fakeact.fun/mcp', {
            method: 'OPTIONS',
            headers: {
                origin: 'https://example.com',
                'access-control-request-method': 'GET',
            },
        }), env);
        assert.notEqual(response.status, 401);
        assert.equal(response.status, 204);
        assert.equal(response.headers.get('www-authenticate'), null);
        const allowMethods = response.headers.get('access-control-allow-methods') ?? '';
        assert.match(allowMethods, /GET/);
        assert.match(allowMethods, /POST/);
        assert.match(allowMethods, /OPTIONS/);
    });

    it('publishes protected-resource metadata for the product endpoint and root fallback', async () => {
        for (const path of [PROTECTED_RESOURCE_PATH, PROTECTED_RESOURCE_ROOT_PATH]) {
            const response = await handleMcpHttp(mcpRequest('GET', undefined, path), env);
            assert.equal(response.status, 200);
            const body = await response.json() as {
                resource?: string;
                scopes_supported?: string[];
                authorization_servers?: string[];
            };
            assert.equal(body.resource, 'https://mail.fakeact.fun/mcp');
            assert.deepEqual(body.scopes_supported, ['profile']);
            assert.deepEqual(body.authorization_servers, ['https://fake-clerk.example.test']);
        }
    });

    it('authenticates tools/call with a valid personal MCP token and scopes queries to that user', async () => {
        const personalToken = 'fm_test_personal_token_with_plenty_of_entropy_123456';
        const expectedHash = await hashMcpToken(personalToken);
        const mailboxQueries: unknown[][] = [];
        let lastUsedUpdated = false;

        const personalDb: MailDb = {
            prepare(sql) {
                return {
                    bind(...params) {
                        return {
                            async run() {
                                if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX')) {
                                    return { results: [] };
                                }
                                if (sql.includes('FROM mcp_tokens WHERE token_hash = ?')) {
                                    if (params[0] === expectedHash) {
                                        return { results: [{ id: 42, user_id: 'user_personal_owner' }] };
                                    }
                                    return { results: [] };
                                }
                                if (sql.startsWith('UPDATE mcp_tokens SET last_used_at')) {
                                    lastUsedUpdated = params[0] === 42 && params[1] === 'user_personal_owner';
                                    return { results: [], meta: { changes: 1 } };
                                }
                                if (sql.includes('FROM user_email_addresses WHERE user_id = ?')) {
                                    mailboxQueries.push(params);
                                    return {
                                        results: [{
                                            id: 11,
                                            email_address: 'mint.leaf42@fakeact.fun',
                                            alias: 'Personal',
                                            created_at: '2026-12-08 09:00:00',
                                        }],
                                    };
                                }
                                return { results: [] };
                            },
                        };
                    },
                };
            },
            async batch() {
                return [];
            },
        };

        const response = await handleMcpHttp(new Request('https://mail.fakeact.fun/mcp', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                authorization: `Bearer ${personalToken}`,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 10,
                method: 'tools/call',
                params: { name: 'list_mailboxes', arguments: {} },
            }),
        }), { MAIL_DB: personalDb });

        assert.equal(response.status, 200);
        const body = await readRpc(response) as {
            result?: {
                isError?: boolean;
                structuredContent?: { mailboxes?: { id: number; email_address: string; alias: string }[] };
            };
        };
        assert.notEqual(body.result?.isError, true);
        assert.deepEqual(body.result?.structuredContent, {
            mailboxes: [{
                id: 11,
                email_address: 'mint.leaf42@fakeact.fun',
                alias: 'Personal',
                created_at: '2026-12-08 09:00:00',
            }],
        });
        assert.deepEqual(mailboxQueries, [['user_personal_owner']]);
        assert.equal(lastUsedUpdated, true);
    });

    it('returns a wait timeout as a normal tool result for the token owner', async () => {
        const personalToken = 'fm_test_wait_token_with_plenty_of_entropy_123456';
        const expectedHash = await hashMcpToken(personalToken);
        const mailQueries: unknown[][] = [];
        const waitDb: MailDb = {
            prepare(sql) {
                return {
                    bind(...params) {
                        return {
                            async run() {
                                const query = sql.trim();
                                if (query.startsWith('CREATE TABLE') || query.startsWith('CREATE INDEX')) return { results: [] };
                                if (query.includes('FROM mcp_tokens WHERE token_hash = ?')) {
                                    return { results: params[0] === expectedHash ? [{ id: 44, user_id: 'user_wait_owner' }] : [] };
                                }
                                if (query.startsWith('UPDATE mcp_tokens SET last_used_at')) return { meta: { changes: 1 } };
                                mailQueries.push(params);
                                if (query.startsWith('SELECT id FROM user_email_addresses')) return { results: [{ id: 11 }] };
                                return { results: [] };
                            },
                        };
                    },
                };
            },
            async batch() {
                return [];
            },
        };
        const response = await handleMcpHttp(toolRequest('wait_for_message', { id: 11, timeout_ms: 0 }, personalToken), { MAIL_DB: waitDb });
        assert.equal(response.status, 200);
        const body = await readRpc(response) as {
            result?: { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] };
        };
        assert.notEqual(body.result?.isError, true);
        assert.deepEqual(body.result?.structuredContent, { timed_out: true, mailbox_id: 11, since: '' });
        assert.deepEqual(JSON.parse(body.result?.content?.[0]?.text ?? '{}'), { timed_out: true, mailbox_id: 11, since: '' });
        assert.ok(mailQueries.every((params) => params.includes('user_wait_owner')));
        assert.equal(mailQueries.some((params) => params.includes('user_personal_owner')), false);
    });

    it('runs all three mutation tools with either bearer type and binds its owner on each mail query', async (t) => {
        const personalToken = 'fm_test_mutation_token_1234567890';
        const tokenHash = await hashMcpToken(personalToken);
        const personalUserId = 'user_personal_mutation_owner';
        const { id, alias } = mutationToolInputs.update_mailbox_alias;
        const { message_id } = mutationToolInputs.delete_message;
        const mailbox = {
            id,
            email_address: 'mint.leaf42@fakeact.fun',
            alias,
            created_at: '2026-12-08 09:00:00',
        };
        const mailQueries: unknown[][] = [];
        const mutationDb: MailDb = {
            prepare(sql) {
                return {
                    bind(...params) {
                        return {
                            async run() {
                                const query = sql.trim();
                                if (query.startsWith('CREATE TABLE') || query.startsWith('CREATE INDEX')) {
                                    return { results: [] };
                                }
                                if (query.includes('FROM mcp_tokens WHERE token_hash = ?')) {
                                    return { results: params[0] === tokenHash ? [{ id: 43, user_id: personalUserId }] : [] };
                                }
                                if (query.startsWith('UPDATE mcp_tokens SET last_used_at')) {
                                    return { meta: { changes: 1 } };
                                }
                                mailQueries.push(params);
                                if (query.startsWith('SELECT id, email_address, alias, created_at')) {
                                    return { results: [mailbox] };
                                }
                                if (query.startsWith('SELECT')) {
                                    return { results: [{ id: 11 }] };
                                }
                                return { meta: { changes: 1 } };
                            },
                        };
                    },
                };
            },
            async batch(statements) {
                return Promise.all(statements.map((statement) => statement.run()));
            },
        };
        const expected = {
            update_mailbox_alias: { mailbox },
            set_message_read_status: { message_id, is_read: 1 },
            delete_message: { message_id, deleted: true },
        };
        const mutationEnv = { MAIL_DB: mutationDb };

        for (const { label, token, userId, requestEnv } of [
            { label: 'personal MCP token', token: personalToken, userId: personalUserId, requestEnv: mutationEnv },
            { label: 'Clerk OAuth token', token: oauthToken, userId: oauthUserId, requestEnv: { ...env, ...mutationEnv } },
        ]) {
            await t.test(label, async () => {
                mailQueries.length = 0;
                for (const name of Object.keys(mutationToolInputs) as (keyof typeof mutationToolInputs)[]) {
                    const response = await handleMcpHttp(toolRequest(name, mutationToolInputs[name], token), requestEnv);
                    assert.equal(response.status, 200, name);
                    const body = await readRpc(response) as {
                        result?: { isError?: boolean; structuredContent?: unknown };
                    };
                    assert.notEqual(body.result?.isError, true, name);
                    assert.deepEqual(body.result?.structuredContent, expected[name], name);
                }
                assert.deepEqual(mailQueries, [
                    [userId, id], [alias, userId, id], [userId, id],
                    [message_id, userId], [userId, 1, userId, message_id, userId],
                    [message_id, userId], [message_id, userId], [userId, message_id, userId], [message_id, userId],
                ]);
            });
        }
        assert.equal(oauthVerifications, Object.keys(mutationToolInputs).length);

        const invalidInputs = [
            ['update_mailbox_alias', { id: 0, alias }],
            ['update_mailbox_alias', { id: 1.5, alias }],
            ['update_mailbox_alias', { id, alias: 'a'.repeat(401) }],
            ['set_message_read_status', { message_id: '', is_read: true }],
            ['set_message_read_status', { message_id, is_read: 1 }],
            ['delete_message', { message_id: 'a'.repeat(2001) }],
        ] as const;
        mailQueries.length = 0;
        for (const [name, args] of invalidInputs) {
            const response = await handleMcpHttp(toolRequest(name, args, personalToken), mutationEnv);
            assert.equal(response.status, 200, name);
            const body = await readRpc(response) as {
                result?: { isError?: boolean; content?: { text: string }[] };
            };
            assert.equal(body.result?.isError, true, name);
            assert.match(body.result?.content?.[0]?.text ?? '', /Input validation error/);
        }
        assert.deepEqual(mailQueries, []);
    });

    it('rejects an invalid or revoked personal MCP token with 401', async () => {
        for (const method of ['GET', 'POST']) {
            const response = await handleMcpHttp(new Request('https://mail.fakeact.fun/mcp', {
                method,
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    authorization: 'Bearer fm_revoked_or_invalid_token_1234567890',
                },
                body: method === 'POST'
                    ? JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'list_mailboxes', arguments: {} } })
                    : undefined,
            }), env);
            assert.equal(response.status, 401);
            assert.equal(
                response.headers.get('www-authenticate'),
                'Bearer resource_metadata="https://mail.fakeact.fun/.well-known/oauth-protected-resource/mcp", error="invalid_token", scope="profile"',
            );
        }
    });

    it('does not serve the anonymous KV mail routes', async () => {
        const response = await handleMcpHttp(mcpRequest('GET', undefined, '/api/get'), env);
        assert.equal(response.status, 404);
    });
});
