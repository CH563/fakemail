/**
 * Logged-in mailbox access. SQL matches the dashboard, settings page,
 * `POST /api/generate`, and `GET /api/getMails`: D1 `MAIL_DB` rows owned by
 * the Clerk `user_id`. Anonymous KV mail (`POST_DB`, `/api/get`) is not used.
 */

import { generate } from 'random-words';
import { extractVerification, type VerificationHints } from './verification';

const MAIL_DOMAIN = '@fakeact.fun';
/**
 * Workers HTTP requests have no hard wall-clock limit while the client stays
 * connected, and waiting on D1 does not count as CPU time. The cap is still
 * 25 seconds: the MCP client default request timeout is 60 seconds, and a
 * Workers Free invocation allows 50 fetch subrequests and 1,000 internal
 * subrequests such as D1. One poll per second stays inside that budget and
 * returns before a client gives up, so a timeout is a normal result.
 */
export const MAX_WAIT_MS = 25_000;
export const DEFAULT_WAIT_MS = 20_000;
export const WAIT_POLL_INTERVAL_MS = 1_000;
const MAX_WAIT_POLLS = Math.floor(MAX_WAIT_MS / WAIT_POLL_INTERVAL_MS) + 2;
const MAX_MAILBOXES = 5;
const MAX_ALIAS_LENGTH = 400;
const OWNED_MESSAGE_IDS_SQL = `SELECT e.id FROM emails e
    JOIN user_email_addresses uea ON e.user_email_id = uea.id
    WHERE e.message_id = ? AND uea.user_id = ?`;

type MailResult = { results?: Record<string, unknown>[]; meta?: { changes?: number } };

export interface MailStatement {
    run(): Promise<MailResult>;
}

export interface MailDb {
    prepare(sql: string): {
        bind(...values: unknown[]): MailStatement;
    };
    batch(statements: MailStatement[]): Promise<MailResult[]>;
}

export type Mailbox = {
    id: number;
    email_address: string;
    alias: string;
    created_at: string;
};

/** Message list row. Body is omitted so a client can choose one `message_id` to read. */
export type MailSummary = {
    message_id: string;
    subject: string;
    sender: string;
    senderName: string;
    cc: string;
    received_at: string;
    is_read: number;
};

/** Same shape as `MailsList` / `GET /api/getMails` items, including `content`. */
export type MailMessage = MailSummary & {
    content: string;
};

export type MailError = { error: string };

export type WaitForMessageOptions = {
    /** message_id already seen, or "" when the mailbox had no messages. Omit to ignore mail already stored. */
    since?: string;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollIntervalMs?: number;
};

export type WaitForMessageResult = {
    timed_out: true;
    mailbox_id: number;
    since: string;
} | {
    timed_out: false;
    mailbox_id: number;
    since: string;
    message: MailMessage;
    verification: VerificationHints;
};

export function isMailError(value: { error: string } | object): value is MailError {
    return 'error' in value && typeof value.error === 'string';
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function integer(value: unknown): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : 0;
}

async function execute(
    db: MailDb,
    sql: string,
    params: unknown[],
    failure: string,
): Promise<MailResult | MailError> {
    try {
        return await db.prepare(sql).bind(...params).run();
    } catch (error) {
        console.error('MCP mail query failed', error);
        return { error: failure };
    }
}

async function query(
    db: MailDb,
    sql: string,
    params: unknown[],
    failure = 'Could not read mail.',
): Promise<Record<string, unknown>[] | MailError> {
    const result = await execute(db, sql, params, failure);
    return isMailError(result) ? result : result.results ?? [];
}

/**
 * Same address shape as `POST /api/generate`: two short words, a dot, and a
 * number from 0 through 999. Callers do not choose the local-part.
 */
export function generateMailboxAddress(): string {
    const generated = generate({ exactly: 2, maxLength: 5 });
    const words = Array.isArray(generated) ? generated : [generated];
    const suffix = Math.floor(Math.random() * 1000);
    return `${words[0]}.${words[1]}${suffix}${MAIL_DOMAIN}`;
}

export async function createMailbox(
    db: MailDb,
    userId: string,
    alias = '',
    generateAddress: () => string = generateMailboxAddress,
): Promise<{ mailbox: Mailbox } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (alias.length > MAX_ALIAS_LENGTH) return { error: 'remark is too long!' };

    const counts = await query(
        db,
        'SELECT count(*) FROM user_email_addresses WHERE user_id = ?',
        [userId],
    );
    if (isMailError(counts)) return counts;
    const countRow = counts[0];
    if (!countRow || !('count(*)' in countRow)) return { error: 'Could not read mail.' };
    if (integer(countRow['count(*)']) >= MAX_MAILBOXES) {
        return { error: "You can't create more than 5 accounts!" };
    }

    const emailAddress = generateAddress();
    const inserted = await query(
        db,
        'INSERT INTO user_email_addresses (user_id, email_address, alias) VALUES (?, ?, ?)',
        [userId, emailAddress, alias],
        'Something wrong or exists, please try again!',
    );
    if (isMailError(inserted)) return inserted;

    const rows = await query(
        db,
        'SELECT id, email_address, alias, created_at FROM user_email_addresses WHERE user_id = ? AND email_address = ?',
        [userId, emailAddress],
    );
    if (isMailError(rows)) return rows;
    const row = rows[0];
    if (!row) return { error: 'Something wrong or exists, please try again!' };
    return { mailbox: toMailbox(row) };
}

export async function updateMailboxAlias(
    db: MailDb,
    userId: string,
    mailboxId: number,
    alias: string,
): Promise<{ mailbox: Mailbox } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!Number.isInteger(mailboxId) || mailboxId <= 0) return { error: 'Mailbox not found.' };
    if (alias.length > MAX_ALIAS_LENGTH) return { error: 'remark is too long!' };

    const params = [userId, mailboxId];
    const failure = 'Could not update mailbox.';
    const owned = await query(db, 'SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?', params, failure);
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Mailbox not found.' };

    const updated = await execute(
        db,
        'UPDATE user_email_addresses SET alias = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?',
        [alias, ...params],
        failure,
    );
    if (isMailError(updated)) return updated;
    if (updated.meta?.changes === 0) return { error: 'Mailbox not found.' };

    const rows = await query(
        db,
        'SELECT id, email_address, alias, created_at FROM user_email_addresses WHERE user_id = ? AND id = ?',
        params,
        failure,
    );
    if (isMailError(rows)) return rows;
    const row = rows[0];
    return row ? { mailbox: toMailbox(row) } : { error: 'Mailbox not found.' };
}

export async function deleteMailbox(
    db: MailDb,
    userId: string,
    mailboxId: number,
): Promise<{ deleted: true; id: number } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!Number.isInteger(mailboxId) || mailboxId <= 0) return { error: 'Mailbox not found.' };

    const owned = await query(
        db,
        'SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?',
        [userId, mailboxId],
    );
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Mailbox not found.' };

    // No foreign keys. Remove this mailbox's mail first, and repeat the owner
    // check inside each statement so another user's rows are not deleted.
    const ownedEmails = `SELECT e.id FROM emails e
        JOIN user_email_addresses uea ON e.user_email_id = uea.id
        WHERE uea.user_id = ? AND uea.id = ?`;
    const statements: [string, unknown[]][] = [
        [`DELETE FROM email_tag_relations WHERE email_id IN (${ownedEmails})`, [userId, mailboxId]],
        [`DELETE FROM email_status WHERE user_id = ? AND email_id IN (${ownedEmails})`, [userId, userId, mailboxId]],
        [`DELETE FROM emails WHERE user_email_id IN (SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?)`, [userId, mailboxId]],
        ['DELETE FROM user_email_addresses WHERE user_id = ? AND id = ?', [userId, mailboxId]],
    ];
    try {
        const results = await db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
        const removed = results[results.length - 1]?.meta?.changes;
        if (removed === 0) return { error: 'Mailbox not found.' };
    } catch (error) {
        console.error('MCP mail delete failed', error);
        return { error: 'Could not delete mailbox.' };
    }
    return { deleted: true, id: mailboxId };
}

export async function listMailboxes(db: MailDb, userId: string): Promise<{ mailboxes: Mailbox[] } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    const rows = await query(
        db,
        'SELECT id, email_address, alias, created_at FROM user_email_addresses WHERE user_id = ? ORDER BY id ASC',
        [userId],
    );
    if (isMailError(rows)) return rows;
    return {
        mailboxes: rows.map(toMailbox),
    };
}

export async function listMessages(
    db: MailDb,
    userId: string,
    mailboxId: number,
): Promise<{ mailbox_id: number; messages: MailSummary[] } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!Number.isInteger(mailboxId) || mailboxId <= 0) return { error: 'Mailbox not found.' };

    const owned = await query(
        db,
        'SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?',
        [userId, mailboxId],
    );
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Mailbox not found.' };

    const rows = await query(
        db,
        `SELECT e.message_id, e.subject, e.sender, e.sender_name, e.cc, e.received_at, es.is_read
         FROM emails e
         JOIN email_status es ON es.email_id = e.id
         WHERE e.user_email_id = ? AND es.user_id = ?
         ORDER BY e.received_at DESC`,
        [mailboxId, userId],
    );
    if (isMailError(rows)) return rows;
    return {
        mailbox_id: mailboxId,
        messages: rows.map(toSummary),
    };
}

export async function getMessage(
    db: MailDb,
    userId: string,
    messageId: string,
): Promise<{ message: MailMessage } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!messageId || messageId.length > 2000) return { error: 'Email not found.' };

    const rows = await query(
        db,
        `SELECT e.message_id, e.subject, e.cc, e.sender_name, e.sender, e.body_text, e.body_html, e.received_at, es.is_read
         FROM emails e
         JOIN email_status es ON es.email_id = e.id
         JOIN user_email_addresses uea ON e.user_email_id = uea.id
         WHERE e.message_id = ? AND uea.user_id = ? AND es.user_id = ?`,
        [messageId, userId, userId],
    );
    if (isMailError(rows)) return rows;
    const row = rows[0];
    if (!row) return { error: 'Email not found.' };
    return {
        message: {
            ...toSummary(row),
            content: text(row.body_text) || text(row.body_html),
        },
    };
}

/**
 * Waits for the next message stored in one mailbox owned by `userId`.
 * `since` is a message_id the caller has already seen, or "" when that
 * mailbox had no messages. A message inserted after that id is visible even
 * if it arrived before this call. Omit `since` to ignore messages already
 * stored. The returned `since` is the cursor for the next call.
 */
export async function waitForMessage(
    db: MailDb,
    userId: string,
    mailboxId: number,
    options: WaitForMessageOptions = {},
): Promise<WaitForMessageResult | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!Number.isInteger(mailboxId) || mailboxId <= 0) return { error: 'Mailbox not found.' };
    if (options.since !== undefined && options.since.length > 2000) return { error: 'Cursor not found.' };

    const owned = await query(
        db,
        'SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?',
        [userId, mailboxId],
    );
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Mailbox not found.' };

    let afterId = 0;
    let since = '';
    if (options.since === undefined) {
        const snapshot = await query(
            db,
            `SELECT e.id, e.message_id
             FROM emails e
             JOIN user_email_addresses uea ON e.user_email_id = uea.id
             WHERE uea.user_id = ? AND uea.id = ?
             ORDER BY e.id DESC
             LIMIT 1`,
            [userId, mailboxId],
        );
        if (isMailError(snapshot)) return snapshot;
        const row = snapshot[0];
        if (row) {
            afterId = integer(row.id);
            since = text(row.message_id);
        }
    } else if (options.since !== '') {
        const cursor = await query(
            db,
            `SELECT e.id
             FROM emails e
             JOIN user_email_addresses uea ON e.user_email_id = uea.id
             WHERE e.message_id = ? AND uea.user_id = ? AND uea.id = ?`,
            [options.since, userId, mailboxId],
        );
        if (isMailError(cursor)) return cursor;
        const row = cursor[0];
        if (!row) return { error: 'Cursor not found.' };
        afterId = integer(row.id);
        since = options.since;
    }

    const timeoutMs = boundedTimeout(options.timeoutMs);
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? delay;
    const interval = options.pollIntervalMs && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : WAIT_POLL_INTERVAL_MS;
    const deadline = now() + timeoutMs;

    for (let poll = 0; poll < MAX_WAIT_POLLS; poll++) {
        const rows = await query(
            db,
            `SELECT e.id, e.message_id, e.subject, e.sender, e.sender_name, e.cc, e.body_text, e.body_html, e.received_at, es.is_read
             FROM emails e
             JOIN email_status es ON es.email_id = e.id
             JOIN user_email_addresses uea ON e.user_email_id = uea.id
             WHERE uea.user_id = ? AND uea.id = ? AND es.user_id = ? AND e.id > ?
             ORDER BY e.id ASC
             LIMIT 1`,
            [userId, mailboxId, userId, afterId],
        );
        if (isMailError(rows)) return rows;
        const row = rows[0];
        if (row) {
            const bodyText = text(row.body_text);
            const bodyHtml = text(row.body_html);
            return {
                timed_out: false,
                mailbox_id: mailboxId,
                since: text(row.message_id),
                message: {
                    ...toSummary(row),
                    content: bodyText || bodyHtml,
                },
                verification: extractVerification({
                    subject: text(row.subject),
                    bodyText,
                    bodyHtml,
                }),
            };
        }
        const remaining = deadline - now();
        if (remaining <= 0) break;
        await sleep(Math.min(interval, remaining));
    }

    return { timed_out: true, mailbox_id: mailboxId, since };
}

function boundedTimeout(timeoutMs: number | undefined): number {
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_WAIT_MS;
    const whole = Math.trunc(timeoutMs);
    if (whole <= 0) return 0;
    return Math.min(whole, MAX_WAIT_MS);
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

export async function setMessageReadStatus(
    db: MailDb,
    userId: string,
    messageId: string,
    isRead: boolean,
): Promise<{ message_id: string; is_read: 0 | 1 } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!messageId || messageId.length > 2000) return { error: 'Email not found.' };

    const failure = 'Could not update message status.';
    const owned = await query(db, OWNED_MESSAGE_IDS_SQL, [messageId, userId], failure);
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Email not found.' };

    const readStatus: 0 | 1 = isRead ? 1 : 0;
    // Preserve the row and its other status fields when replacing it.
    const updated = await execute(
        db,
        `INSERT OR REPLACE INTO email_status
         (email_id, user_id, is_read, id, is_starred, is_archived, notes, created_at, updated_at)
         SELECT e.id, ?, ?, es.id,
             CASE WHEN es.id IS NULL THEN 0 ELSE es.is_starred END,
             CASE WHEN es.id IS NULL THEN 0 ELSE es.is_archived END,
             es.notes, COALESCE(es.created_at, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP
         FROM emails e
         JOIN user_email_addresses uea ON e.user_email_id = uea.id
         LEFT JOIN email_status es ON es.email_id = e.id AND es.user_id = ?
         WHERE e.message_id = ? AND uea.user_id = ?`,
        [userId, readStatus, userId, messageId, userId],
        failure,
    );
    if (isMailError(updated)) return updated;
    if (updated.meta?.changes === 0) return { error: 'Email not found.' };
    return { message_id: messageId, is_read: readStatus };
}

export async function deleteMessage(
    db: MailDb,
    userId: string,
    messageId: string,
): Promise<{ deleted: true; message_id: string } | MailError> {
    if (!userId) return { error: 'Sign in is required.' };
    if (!messageId || messageId.length > 2000) return { error: 'Email not found.' };

    const failure = 'Could not delete email.';
    const owned = await query(db, OWNED_MESSAGE_IDS_SQL, [messageId, userId], failure);
    if (isMailError(owned)) return owned;
    if (owned.length === 0) return { error: 'Email not found.' };

    const statements: [string, unknown[]][] = [
        [`DELETE FROM email_tag_relations WHERE email_id IN (${OWNED_MESSAGE_IDS_SQL})`, [messageId, userId]],
        [`DELETE FROM email_status WHERE user_id = ? AND email_id IN (${OWNED_MESSAGE_IDS_SQL})`, [userId, messageId, userId]],
        [`DELETE FROM emails WHERE message_id = ? AND user_email_id IN (SELECT id FROM user_email_addresses WHERE user_id = ?)`, [messageId, userId]],
    ];
    try {
        const results = await db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
        if (results[2]?.meta?.changes === 0) return { error: 'Email not found.' };
    } catch (error) {
        console.error('MCP mail delete failed', error);
        return { error: failure };
    }
    return { deleted: true, message_id: messageId };
}

function toMailbox(row: Record<string, unknown>): Mailbox {
    return {
        id: integer(row.id),
        email_address: text(row.email_address),
        alias: text(row.alias),
        created_at: text(row.created_at),
    };
}

function toSummary(row: Record<string, unknown>): MailSummary {
    return {
        message_id: text(row.message_id),
        subject: text(row.subject),
        sender: text(row.sender),
        senderName: text(row.sender_name),
        cc: text(row.cc),
        received_at: text(row.received_at),
        is_read: integer(row.is_read),
    };
}
