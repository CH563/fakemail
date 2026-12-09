import type { APIRoute, APIContext } from 'astro';
import { createMcpToken, isTokenError, listMcpTokens, revokeMcpToken } from '@/lib/mcp/token';

const JSON_HEADERS = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
};

function json(payload: Record<string, unknown>, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: JSON_HEADERS,
    });
}

function getAuthenticatedDb(locals: APIContext['locals']):
    | { error: Response }
    | { userId: string; db: D1Database } {
    const { userId } = locals.auth();
    if (!userId) {
        return { error: json({ status: 'unauthorized', code: 401, msg: 'please login!' }, 401) };
    }
    const db = locals.runtime?.env?.MAIL_DB;
    if (!db) {
        return { error: json({ status: 'server error', code: 500, msg: 'MAIL_DB is not configured.' }, 500) };
    }
    return { userId, db };
}

export const GET: APIRoute = async ({ locals }: APIContext) => {
    const auth = getAuthenticatedDb(locals);
    if ('error' in auth) return auth.error;

    const result = await listMcpTokens(auth.db, auth.userId);
    if (isTokenError(result)) {
        return json({ status: 'error', code: 500, msg: result.error }, 500);
    }
    return json({ status: 'ok', code: 200, tokens: result.tokens });
};

export const POST: APIRoute = async ({ request, locals }: APIContext) => {
    const auth = getAuthenticatedDb(locals);
    if ('error' in auth) return auth.error;

    let name: string | undefined;
    try {
        const body = await request.json() as { name?: unknown };
        if (typeof body?.name === 'string') {
            name = body.name;
        }
    } catch {
        // Empty body is allowed; defaults to 'Default'
    }

    const result = await createMcpToken(auth.db, auth.userId, name);
    if (isTokenError(result)) {
        return json({ status: 'bad request', code: 400, msg: result.error }, 400);
    }
    return json({
        status: 'ok',
        code: 200,
        token: result.token,
        record: result.record,
    });
};

export const DELETE: APIRoute = async ({ request, locals }: APIContext) => {
    const auth = getAuthenticatedDb(locals);
    if ('error' in auth) return auth.error;

    let id = 0;
    try {
        const body = await request.json() as { id?: unknown };
        id = typeof body?.id === 'number' ? body.id : Number(body?.id);
    } catch {
        return json({ status: 'bad request', code: 400, msg: 'id is required!' }, 400);
    }

    const result = await revokeMcpToken(auth.db, auth.userId, id);
    if (isTokenError(result)) {
        return json({ status: 'bad request', code: 400, msg: result.error }, 400);
    }
    return json({ status: 'ok', code: 200, deleted: true, id: result.id });
};
