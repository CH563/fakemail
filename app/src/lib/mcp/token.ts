/**
 * Personal MCP tokens stored as SHA-256 hashes in D1 (`mcp_tokens`).
 * Allows a signed-in user to create long-lived tokens on `/settings` and
 * authenticate Streamable HTTP MCP clients with `Authorization: Bearer fm_...`.
 */

import type { MailDb } from './mail';

export const MCP_TOKEN_PREFIX = 'fm_';
export const MAX_MCP_TOKENS = 5;
export const MAX_TOKEN_NAME_LENGTH = 80;
const TOKEN_PREFIX_DISPLAY_LENGTH = 12;

export type McpTokenRecord = {
    id: number;
    name: string;
    token_prefix: string;
    created_at: string;
    last_used_at: string | null;
};

export type CreatedMcpToken = {
    token: string;
    record: McpTokenRecord;
};

export type VerifiedMcpToken = {
    userId: string;
    tokenId: number;
};

export type TokenError = { error: string };

export function isTokenError(value: { error: string } | object): value is TokenError {
    return 'error' in value && typeof value.error === 'string';
}

export function extractBearerToken(authorizationHeader: string | null | undefined): string | undefined {
    if (!authorizationHeader) return undefined;
    const match = authorizationHeader.trim().match(/^Bearer\s+(\S+)$/i);
    return match?.[1];
}

export function hasPersonalMcpTokenPrefix(token: string | undefined): token is string {
    return typeof token === 'string' && token.startsWith(MCP_TOKEN_PREFIX);
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function nullableText(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function integer(value: unknown): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : 0;
}

function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generatePlaintextToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return `${MCP_TOKEN_PREFIX}${toBase64Url(bytes)}`;
}

export async function hashMcpToken(token: string): Promise<string> {
    const data = new TextEncoder().encode(token);
    const digest = await crypto.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

const ensuredDbs = new WeakMap<MailDb, Promise<void>>();

/**
 * Lazily ensures `mcp_tokens` exists in D1 so deployments work immediately
 * without requiring a manual migration before first use.
 */
export async function ensureMcpTokensTable(db: MailDb): Promise<void> {
    let pending = ensuredDbs.get(db);
    if (!pending) {
        pending = (async () => {
            await db.prepare(`CREATE TABLE IF NOT EXISTS mcp_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL DEFAULT 'Default',
                token_hash TEXT NOT NULL,
                token_prefix TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                last_used_at DATETIME,
                UNIQUE (token_hash)
            )`).bind().run();
            await db.prepare(
                'CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user_id ON mcp_tokens(user_id)',
            ).bind().run();
        })().catch((error) => {
            ensuredDbs.delete(db);
            throw error;
        });
        ensuredDbs.set(db, pending);
    }
    await pending;
}

function toTokenRecord(row: Record<string, unknown>): McpTokenRecord {
    return {
        id: integer(row.id),
        name: text(row.name),
        token_prefix: text(row.token_prefix),
        created_at: text(row.created_at),
        last_used_at: nullableText(row.last_used_at),
    };
}

export async function listMcpTokens(
    db: MailDb,
    userId: string,
): Promise<{ tokens: McpTokenRecord[] } | TokenError> {
    if (!userId) return { error: 'Sign in is required.' };
    try {
        await ensureMcpTokensTable(db);
        const result = await db
            .prepare(
                'SELECT id, name, token_prefix, created_at, last_used_at FROM mcp_tokens WHERE user_id = ? ORDER BY id DESC',
            )
            .bind(userId)
            .run();
        return {
            tokens: (result.results ?? []).map(toTokenRecord),
        };
    } catch (error) {
        console.error('Failed to list MCP tokens', error);
        return { error: 'Could not load MCP tokens.' };
    }
}

export async function createMcpToken(
    db: MailDb,
    userId: string,
    rawName?: string,
    generateToken: () => string = generatePlaintextToken,
): Promise<CreatedMcpToken | TokenError> {
    if (!userId) return { error: 'Sign in is required.' };
    const trimmed = (rawName ?? '').trim();
    if (trimmed.length > MAX_TOKEN_NAME_LENGTH) {
        return { error: `Token name must be at most ${MAX_TOKEN_NAME_LENGTH} characters.` };
    }
    const name = trimmed || 'Default';

    try {
        await ensureMcpTokensTable(db);
        const plaintext = generateToken();
        const tokenHash = await hashMcpToken(plaintext);
        const tokenPrefix = plaintext.slice(0, TOKEN_PREFIX_DISPLAY_LENGTH);

        const inserted = await db
            .prepare(`INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix)
                SELECT ?, ?, ?, ?
                WHERE (SELECT COUNT(*) FROM mcp_tokens WHERE user_id = ?) < ?`)
            .bind(userId, name, tokenHash, tokenPrefix, userId, MAX_MCP_TOKENS)
            .run();
        if (inserted.meta?.changes === 0) {
            return { error: `You can have at most ${MAX_MCP_TOKENS} active MCP tokens.` };
        }

        const selected = await db
            .prepare(
                'SELECT id, name, token_prefix, created_at, last_used_at FROM mcp_tokens WHERE user_id = ? AND token_hash = ? LIMIT 1',
            )
            .bind(userId, tokenHash)
            .run();
        const row = selected.results?.[0];
        if (!row) return { error: 'Could not create MCP token.' };

        return {
            token: plaintext,
            record: toTokenRecord(row),
        };
    } catch (error) {
        console.error('Failed to create MCP token', error);
        return { error: 'Could not create MCP token.' };
    }
}

export async function revokeMcpToken(
    db: MailDb,
    userId: string,
    tokenId: number,
): Promise<{ deleted: true; id: number } | TokenError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!Number.isInteger(tokenId) || tokenId <= 0) return { error: 'Token not found.' };

    try {
        await ensureMcpTokensTable(db);
        const result = await db
            .prepare('DELETE FROM mcp_tokens WHERE user_id = ? AND id = ?')
            .bind(userId, tokenId)
            .run();
        if (result.meta?.changes === 0) {
            return { error: 'Token not found.' };
        }
        return { deleted: true, id: tokenId };
    } catch (error) {
        console.error('Failed to revoke MCP token', error);
        return { error: 'Could not revoke MCP token.' };
    }
}

export async function verifyMcpToken(
    db: MailDb,
    plaintextToken: string,
): Promise<VerifiedMcpToken | null> {
    if (!hasPersonalMcpTokenPrefix(plaintextToken)) return null;
    if (plaintextToken.length < 20 || plaintextToken.length > 200) return null;

    await ensureMcpTokensTable(db);
    const tokenHash = await hashMcpToken(plaintextToken);
    const result = await db
        .prepare('SELECT id, user_id FROM mcp_tokens WHERE token_hash = ? LIMIT 1')
        .bind(tokenHash)
        .run();
    const row = result.results?.[0];
    if (!row) return null;

    const userId = text(row.user_id);
    const tokenId = integer(row.id);
    if (!userId || tokenId <= 0) return null;

    // Best-effort last_used_at tracking; never fail authentication on a write error.
    try {
        await db
            .prepare('UPDATE mcp_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
            .bind(tokenId, userId)
            .run();
    } catch (error) {
        console.error('Failed to update MCP token last_used_at', error);
    }

    return { userId, tokenId };
}
