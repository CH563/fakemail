import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MailDb } from './mail.ts';
import {
    MCP_TOKEN_PREFIX,
    createMcpToken,
    extractBearerToken,
    generatePlaintextToken,
    hasPersonalMcpTokenPrefix,
    hashMcpToken,
    listMcpTokens,
    revokeMcpToken,
    verifyMcpToken,
} from './token.ts';

type StoredRow = {
    id: number;
    user_id: string;
    name: string;
    token_hash: string;
    token_prefix: string;
    created_at: string;
    last_used_at: string | null;
};

function createMemoryTokenDb(options?: { failLastUsedUpdate?: boolean }): { db: MailDb; rows: StoredRow[] } {
    const rows: StoredRow[] = [];
    let nextId = 1;

    const db: MailDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async run() {
                            const normalized = sql.replace(/\s+/g, ' ').trim();
                            if (normalized.startsWith('CREATE TABLE') || normalized.startsWith('CREATE INDEX')) {
                                return { results: [] };
                            }
                            if (normalized === 'INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM mcp_tokens WHERE user_id = ?) < ?') {
                                const [user_id, name, token_hash, token_prefix, limitUserId, limit] = params as [
                                    string, string, string, string, string, number,
                                ];
                                assert.equal(limitUserId, user_id);
                                if (rows.filter((r) => r.user_id === limitUserId).length >= limit) {
                                    return { results: [], meta: { changes: 0 } };
                                }
                                if (rows.some((r) => r.token_hash === token_hash)) {
                                    throw new Error('UNIQUE constraint failed');
                                }
                                rows.push({
                                    id: nextId++,
                                    user_id,
                                    name,
                                    token_hash,
                                    token_prefix,
                                    created_at: '2026-12-08 09:00:00',
                                    last_used_at: null,
                                });
                                return { results: [], meta: { changes: 1 } };
                            }
                            if (normalized.includes('WHERE user_id = ? AND token_hash = ?')) {
                                const [userId, hash] = params as [string, string];
                                const found = rows.filter((r) => r.user_id === userId && r.token_hash === hash);
                                return { results: found };
                            }
                            if (normalized.startsWith('SELECT id, name, token_prefix, created_at, last_used_at FROM mcp_tokens WHERE user_id = ?')) {
                                const userId = String(params[0]);
                                const found = rows
                                    .filter((r) => r.user_id === userId)
                                    .sort((a, b) => b.id - a.id);
                                return { results: found };
                            }
                            if (normalized.startsWith('SELECT id, user_id FROM mcp_tokens WHERE token_hash = ?')) {
                                const hash = String(params[0]);
                                const found = rows.filter((r) => r.token_hash === hash);
                                return { results: found.map((r) => ({ id: r.id, user_id: r.user_id })) };
                            }
                            if (normalized === 'UPDATE mcp_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?') {
                                if (options?.failLastUsedUpdate) {
                                    throw new Error('write error');
                                }
                                const [id, userId] = params as [number, string];
                                const target = rows.find((r) => r.id === id && r.user_id === userId);
                                if (target) target.last_used_at = '2026-12-08 10:00:00';
                                return { results: [], meta: { changes: target ? 1 : 0 } };
                            }
                            if (normalized.startsWith('DELETE FROM mcp_tokens WHERE user_id = ? AND id = ?')) {
                                const [userId, id] = params as [string, number];
                                const index = rows.findIndex((r) => r.user_id === userId && r.id === id);
                                if (index === -1) return { results: [], meta: { changes: 0 } };
                                rows.splice(index, 1);
                                return { results: [], meta: { changes: 1 } };
                            }
                            throw new Error(`Unexpected SQL in test: ${normalized}`);
                        },
                    };
                },
            };
        },
        async batch(statements) {
            const out = [];
            for (const stmt of statements) out.push(await stmt.run());
            return out;
        },
    };

    return { db, rows };
}

describe('personal MCP tokens', () => {
    it('parses Bearer headers and identifies fm_ tokens', () => {
        assert.equal(extractBearerToken('Bearer fm_abc123'), 'fm_abc123');
        assert.equal(extractBearerToken('bearer   fm_abc123  '), 'fm_abc123');
        assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), undefined);
        assert.equal(extractBearerToken(''), undefined);
        assert.equal(extractBearerToken(undefined), undefined);

        assert.equal(hasPersonalMcpTokenPrefix('fm_abc'), true);
        assert.equal(hasPersonalMcpTokenPrefix('eyJhbGciOiJSUzI1NiJ9.payload.sig'), false);
        assert.equal(hasPersonalMcpTokenPrefix(undefined), false);
    });

    it('generates high-entropy fm_ tokens and deterministic SHA-256 hashes', async () => {
        const t1 = generatePlaintextToken();
        const t2 = generatePlaintextToken();
        assert.ok(t1.startsWith(MCP_TOKEN_PREFIX));
        assert.ok(t1.length >= 40);
        assert.notEqual(t1, t2);

        const h1 = await hashMcpToken(t1);
        const h1Again = await hashMcpToken(t1);
        assert.equal(h1, h1Again);
        assert.match(h1, /^[0-9a-f]{64}$/);
        assert.notEqual(h1, await hashMcpToken(t2));
    });

    it('creates, lists, verifies, updates last_used_at, and revokes tokens with user isolation', async () => {
        const { db, rows } = createMemoryTokenDb();

        const created = await createMcpToken(db, 'user_alice', '  Cursor  ');
        assert.ok(!('error' in created));
        assert.ok(created.token.startsWith('fm_'));
        assert.equal(created.record.name, 'Cursor');
        assert.equal(created.record.token_prefix, created.token.slice(0, 12));
        assert.equal(created.record.last_used_at, null);
        // Stored row must hold hash, never plaintext
        assert.equal(rows.length, 1);
        assert.notEqual(rows[0].token_hash, created.token);
        assert.equal(rows[0].token_hash, await hashMcpToken(created.token));

        // Another user cannot see Alice's token
        const bobList = await listMcpTokens(db, 'user_bob');
        assert.deepEqual(bobList, { tokens: [] });

        // Verification resolves Alice and records last_used_at
        const verified = await verifyMcpToken(db, created.token);
        assert.deepEqual(verified, { userId: 'user_alice', tokenId: created.record.id });
        const aliceList = await listMcpTokens(db, 'user_alice');
        assert.ok(!('error' in aliceList));
        assert.equal(aliceList.tokens.length, 1);
        assert.equal(aliceList.tokens[0].last_used_at, '2026-12-08 10:00:00');

        // Bob cannot revoke Alice's token
        const bobRevoke = await revokeMcpToken(db, 'user_bob', created.record.id);
        assert.deepEqual(bobRevoke, { error: 'Token not found.' });

        // Alice revokes her token; subsequent verify returns null
        const aliceRevoke = await revokeMcpToken(db, 'user_alice', created.record.id);
        assert.deepEqual(aliceRevoke, { deleted: true, id: created.record.id });
        assert.equal(await verifyMcpToken(db, created.token), null);
    });

    it('enforces max 5 tokens and name length limit', async () => {
        const { db } = createMemoryTokenDb();
        const tooLong = await createMcpToken(db, 'user_alice', 'a'.repeat(81));
        assert.deepEqual(tooLong, { error: 'Token name must be at most 80 characters.' });

        for (let i = 1; i <= 5; i++) {
            const res = await createMcpToken(db, 'user_alice', `Client ${i}`);
            assert.ok(!('error' in res));
        }
        const sixth = await createMcpToken(db, 'user_alice', 'Client 6');
        assert.deepEqual(sixth, { error: 'You can have at most 5 active MCP tokens.' });
    });

    it('enforces the limit per user across concurrent creates', async () => {
        const { db, rows } = createMemoryTokenDb();
        const [aliceResults, bobResult] = await Promise.all([
            Promise.all(Array.from({ length: 6 }, () => createMcpToken(db, 'user_alice'))),
            createMcpToken(db, 'user_bob', '  '),
        ]);

        assert.equal(aliceResults.filter((result) => !('error' in result)).length, 5);
        assert.deepEqual(aliceResults.filter((result) => 'error' in result), [
            { error: 'You can have at most 5 active MCP tokens.' },
        ]);
        assert.equal(rows.filter((row) => row.user_id === 'user_alice').length, 5);
        assert.ok(!('error' in bobResult));
        assert.equal(bobResult.record.name, 'Default');
    });

    it('still authenticates when last_used_at update throws', async () => {
        const { db } = createMemoryTokenDb({ failLastUsedUpdate: true });
        const created = await createMcpToken(db, 'user_alice', 'Cursor');
        assert.ok(!('error' in created));
        const verified = await verifyMcpToken(db, created.token);
        assert.deepEqual(verified, { userId: 'user_alice', tokenId: created.record.id });
    });
});
