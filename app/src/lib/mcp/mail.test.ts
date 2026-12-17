import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    MAX_WAIT_MS, WAIT_POLL_INTERVAL_MS, createMailbox, deleteMailbox, deleteMessage, generateMailboxAddress,
    getMessage, listMailboxes, listMessages, setMessageReadStatus, updateMailboxAlias, waitForMessage, type MailDb,
} from './mail.ts';

type Call = { sql: string; params: unknown[] };
type RunResult = { results?: Record<string, unknown>[]; meta?: { changes?: number } };

function createDb(respond: (sql: string, params: unknown[]) => RunResult | Record<string, unknown>[]): { db: MailDb; calls: Call[] } {
    const calls: Call[] = [];
    const db: MailDb = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async run() {
                            calls.push({ sql, params });
                            const result = respond(sql, params);
                            return Array.isArray(result) ? { results: result } : result;
                        },
                    };
                },
            };
        },
        async batch(statements) {
            const results = [];
            for (const statement of statements) results.push(await statement.run());
            return results;
        },
    };
    return { db, calls };
}

describe('logged-in mail queries', () => {
    it('lists only the bound user mailboxes', async () => {
        const { db, calls } = createDb(() => [{
            id: 7,
            email_address: 'owner.box@example.test',
            alias: 'Owner',
            created_at: '2026-01-01 00:00:00',
        }]);
        const result = await listMailboxes(db, 'user_owner');
        assert.deepEqual(result, {
            mailboxes: [{
                id: 7,
                email_address: 'owner.box@example.test',
                alias: 'Owner',
                created_at: '2026-01-01 00:00:00',
            }],
        });
        assert.equal(calls.length, 1);
        assert.match(calls[0].sql, /user_id = \?/);
        assert.deepEqual(calls[0].params, ['user_owner']);
    });

    it('does not list messages for a mailbox the user does not own', async () => {
        const { db, calls } = createDb(() => []);
        const result = await listMessages(db, 'user_owner', 2);
        assert.deepEqual(result, { error: 'Mailbox not found.' });
        assert.equal(calls.length, 1);
        assert.match(calls[0].sql, /user_email_addresses/);
        assert.deepEqual(calls[0].params, ['user_owner', 2]);
    });

    it('lists message metadata without selecting the body', async () => {
        const { db, calls } = createDb((sql) => {
            if (sql.includes('user_email_addresses')) return [{ id: 7 }];
            return [{
                message_id: 'msg-sample',
                subject: 'Hello',
                sender: 'sender@example.test',
                sender_name: 'Sender',
                cc: '',
                received_at: '2026-01-03T00:00:00.000Z',
                is_read: 0,
                body_text: 'this column must not be selected',
            }];
        });
        const result = await listMessages(db, 'user_owner', 7);
        assert.deepEqual(result, {
            mailbox_id: 7,
            messages: [{
                message_id: 'msg-sample',
                subject: 'Hello',
                sender: 'sender@example.test',
                senderName: 'Sender',
                cc: '',
                received_at: '2026-01-03T00:00:00.000Z',
                is_read: 0,
            }],
        });
        const messageSql = calls[1].sql;
        assert.doesNotMatch(messageSql, /body_text|body_html/);
        assert.deepEqual(calls[1].params, [7, 'user_owner']);
    });

    it('returns the plain-text body for a message owned by the user', async () => {
        const { db, calls } = createDb(() => [{
            message_id: 'msg-sample',
            subject: 'Hello',
            sender: 'sender@example.test',
            sender_name: 'Sender',
            cc: 'cc@example.test',
            body_text: 'Fake sample body for tests.',
            body_html: '<p>not used when text exists</p>',
            received_at: '2026-01-03T00:00:00.000Z',
            is_read: 1,
        }]);
        const result = await getMessage(db, 'user_owner', 'msg-sample');
        assert.deepEqual(result, {
            message: {
                message_id: 'msg-sample',
                subject: 'Hello',
                sender: 'sender@example.test',
                senderName: 'Sender',
                cc: 'cc@example.test',
                content: 'Fake sample body for tests.',
                received_at: '2026-01-03T00:00:00.000Z',
                is_read: 1,
            },
        });
        assert.match(calls[0].sql, /uea\.user_id = \?/);
        assert.deepEqual(calls[0].params, ['msg-sample', 'user_owner', 'user_owner']);
    });

    it('falls back to HTML when the plain-text body is empty', async () => {
        const { db } = createDb(() => [{
            message_id: 'msg-html',
            subject: '',
            sender: 'sender@example.test',
            sender_name: '',
            cc: '',
            body_text: '',
            body_html: '<p>Fake HTML sample.</p>',
            received_at: '2026-01-03T00:00:00.000Z',
            is_read: 0,
        }]);
        const result = await getMessage(db, 'user_owner', 'msg-html');
        assert.equal('message' in result && result.message.content, '<p>Fake HTML sample.</p>');
    });

    it('does not return another user message when the query is empty', async () => {
        const { db } = createDb(() => []);
        const result = await getMessage(db, 'user_owner', 'msg-other');
        assert.deepEqual(result, { error: 'Email not found.' });
    });

    it('returns a read error when D1 throws', async () => {
        const db: MailDb = {
            prepare() {
                return {
                    bind() {
                        return {
                            async run() {
                                throw new Error('d1 down');
                            },
                        };
                    },
                };
            },
            async batch() {
                throw new Error('d1 down');
            },
        };
        const result = await listMailboxes(db, 'user_owner');
        assert.deepEqual(result, { error: 'Could not read mail.' });
    });

    it('generates an address with two short words and does not take a local-part', () => {
        for (let i = 0; i < 20; i++) {
            assert.match(generateMailboxAddress(), /^[a-z]{1,5}\.[a-z]{1,5}\d{1,3}@fakeact\.fun$/);
        }
    });

    it('returns the created mailbox, including the database id and timestamp', async () => {
        const { db, calls } = createDb((sql) => {
            if (sql.startsWith('SELECT count')) return [{ 'count(*)': 1 }];
            if (sql.startsWith('INSERT')) return [];
            return [{
                id: 9,
                email_address: 'red.oak12@fakeact.fun',
                alias: 'signup',
                created_at: '2026-02-02 00:00:00',
            }];
        });
        const result = await createMailbox(db, 'user_owner', 'signup', () => 'red.oak12@fakeact.fun');
        assert.deepEqual(result, {
            mailbox: {
                id: 9,
                email_address: 'red.oak12@fakeact.fun',
                alias: 'signup',
                created_at: '2026-02-02 00:00:00',
            },
        });
        assert.deepEqual(calls[0].params, ['user_owner']);
        assert.match(calls[0].sql, /user_email_addresses/);
        assert.match(calls[1].sql, /INSERT INTO user_email_addresses/);
        assert.deepEqual(calls[1].params, ['user_owner', 'red.oak12@fakeact.fun', 'signup']);
        assert.match(calls[2].sql, /user_id = \? AND email_address = \?/);
        assert.deepEqual(calls[2].params, ['user_owner', 'red.oak12@fakeact.fun']);
    });

    it('rejects a sixth mailbox and an alias longer than 400 characters', async () => {
        const limited = createDb(() => [{ 'count(*)': 5 }]);
        const overLimit = await createMailbox(limited.db, 'user_owner', 'notes', () => 'red.oak12@fakeact.fun');
        assert.deepEqual(overLimit, { error: "You can't create more than 5 accounts!" });
        assert.equal(limited.calls.length, 1);
        assert.doesNotMatch(limited.calls[0].sql, /INSERT/i);

        const tooLong = createDb(() => []);
        const rejected = await createMailbox(tooLong.db, 'user_owner', 'x'.repeat(401));
        assert.deepEqual(rejected, { error: 'remark is too long!' });
        assert.equal(tooLong.calls.length, 0);
    });

    it('returns the generate error when the insert fails', async () => {
        const { db, calls } = createDb((sql) => {
            if (sql.startsWith('SELECT count')) return [{ 'count(*)': 0 }];
            throw new Error('unique');
        });
        const result = await createMailbox(db, 'user_owner', '', () => 'red.oak12@fakeact.fun');
        assert.deepEqual(result, { error: 'Something wrong or exists, please try again!' });
        assert.equal(calls.length, 2);
        assert.doesNotMatch(calls.map((call) => call.sql).join('\n'), /SELECT id/);
    });

    it('does not delete a mailbox the user does not own', async () => {
        const { db, calls } = createDb(() => []);
        const result = await deleteMailbox(db, 'user_owner', 2);
        assert.deepEqual(result, { error: 'Mailbox not found.' });
        assert.equal(calls.length, 1);
        assert.doesNotMatch(calls[0].sql, /DELETE/i);
        assert.deepEqual(calls[0].params, ['user_owner', 2]);
    });

    it('deletes only that user\'s mailbox, messages, status, and tag relations', async () => {
        const { db, calls } = createDb((sql) => {
            if (sql.startsWith('SELECT')) return [{ id: 7 }];
            if (sql.startsWith('DELETE FROM user_email_addresses')) return { results: [], meta: { changes: 1 } };
            return [];
        });
        const result = await deleteMailbox(db, 'user_owner', 7);
        assert.deepEqual(result, { deleted: true, id: 7 });
        const deletes = calls.slice(1);
        assert.deepEqual(deletes.map((call) => call.sql.replace(/\s+/g, ' ').trim()), [
            'DELETE FROM email_tag_relations WHERE email_id IN (SELECT e.id FROM emails e JOIN user_email_addresses uea ON e.user_email_id = uea.id WHERE uea.user_id = ? AND uea.id = ?)',
            'DELETE FROM email_status WHERE user_id = ? AND email_id IN (SELECT e.id FROM emails e JOIN user_email_addresses uea ON e.user_email_id = uea.id WHERE uea.user_id = ? AND uea.id = ?)',
            'DELETE FROM emails WHERE user_email_id IN (SELECT id FROM user_email_addresses WHERE user_id = ? AND id = ?)',
            'DELETE FROM user_email_addresses WHERE user_id = ? AND id = ?',
        ]);
        assert.deepEqual(deletes[0].params, ['user_owner', 7]);
        assert.deepEqual(deletes[1].params, ['user_owner', 'user_owner', 7]);
        assert.deepEqual(deletes[2].params, ['user_owner', 7]);
        assert.deepEqual(deletes[3].params, ['user_owner', 7]);
        assert.equal(calls.some((call) => /email_tags\b/.test(call.sql) && !call.sql.includes('email_tag_relations')), false);
    });

    it('does not report success when the owned mailbox row was not removed', async () => {
        const { db } = createDb((sql) => {
            if (sql.startsWith('SELECT')) return [{ id: 7 }];
            if (sql.startsWith('DELETE FROM user_email_addresses')) return { results: [], meta: { changes: 0 } };
            return [];
        });
        const result = await deleteMailbox(db, 'user_owner', 7);
        assert.deepEqual(result, { error: 'Mailbox not found.' });
    });

    it('returns a delete error when the batch throws', async () => {
        const { db } = createDb((sql) => {
            if (sql.startsWith('SELECT')) return [{ id: 7 }];
            throw new Error('d1 down');
        });
        const result = await deleteMailbox(db, 'user_owner', 7);
        assert.deepEqual(result, { error: 'Could not delete mailbox.' });
    });
});

describe('updateMailboxAlias', () => {
    for (const alias of ['New alias', '']) {
        it(`returns the mailbox after ${alias ? 'updating' : 'clearing'} its alias`, async () => {
            const mailbox = { id: 7, email_address: 'owner.box@example.test', alias, created_at: '2026-01-01 00:00:00' };
            const { db, calls } = createDb((sql) => {
                if (sql.startsWith('SELECT id FROM')) return [{ id: 7 }];
                if (sql.startsWith('UPDATE')) return { meta: { changes: 1 } };
                return [mailbox];
            });
            assert.deepEqual(await updateMailboxAlias(db, 'user_owner', 7, alias), { mailbox });
            assert.match(calls[0].sql, /^SELECT id FROM user_email_addresses WHERE user_id = \? AND id = \?$/);
            assert.match(calls[1].sql, /^UPDATE user_email_addresses SET alias = \?, updated_at = CURRENT_TIMESTAMP WHERE user_id = \? AND id = \?$/);
            assert.match(calls[2].sql, /^SELECT id, email_address, alias, created_at FROM user_email_addresses WHERE user_id = \? AND id = \?$/);
            assert.deepEqual(calls.map(({ params }) => params), [['user_owner', 7], [alias, 'user_owner', 7], ['user_owner', 7]]);
        });
    }

    it('rejects invalid input before querying D1', async () => {
        const { db, calls } = createDb(() => []);
        assert.deepEqual(await updateMailboxAlias(db, '', 7, 'alias'), { error: 'Sign in is required.' });
        for (const id of [0, -1, 1.5]) {
            assert.deepEqual(await updateMailboxAlias(db, 'user_owner', id, 'alias'), { error: 'Mailbox not found.' });
        }
        assert.deepEqual(await updateMailboxAlias(db, 'user_owner', 7, 'x'.repeat(401)), { error: 'remark is too long!' });
        assert.equal(calls.length, 0);
    });

    it('does not update a mailbox the user does not own', async () => {
        const { db, calls } = createDb(() => []);
        assert.deepEqual(await updateMailboxAlias(db, 'user_owner', 7, 'alias'), { error: 'Mailbox not found.' });
        assert.equal(calls.length, 1);
        assert.match(calls[0].sql, /^SELECT/);
        assert.deepEqual(calls[0].params, ['user_owner', 7]);
    });

    it('returns not found if the mailbox disappears before or after the update', async () => {
        for (const changes of [0, 1]) {
            const { db } = createDb((sql) => {
                if (sql.startsWith('SELECT id FROM')) return [{ id: 7 }];
                if (sql.startsWith('UPDATE')) return { meta: { changes } };
                return [];
            });
            assert.deepEqual(await updateMailboxAlias(db, 'user_owner', 7, 'alias'), { error: 'Mailbox not found.' });
        }
    });

    it('returns a mailbox update error when D1 throws', async () => {
        const { db } = createDb((sql) => {
            if (sql.startsWith('SELECT')) return [{ id: 7 }];
            throw new Error('d1 down');
        });
        assert.deepEqual(await updateMailboxAlias(db, 'user_owner', 7, 'alias'), { error: 'Could not update mailbox.' });
    });
});

describe('message mutations', () => {
    const userId = 'user_owner';
    const messageId = 'msg-sample';

    for (const isRead of [true, false]) {
        it(`marks a message as ${isRead ? 'read' : 'unread'} while retaining its existing status fields`, async () => {
            const { db, calls } = createDb((sql) => sql.startsWith('SELECT') ? [{ id: 7 }] : { meta: { changes: 1 } });
            const readStatus = isRead ? 1 : 0;
            assert.deepEqual(await setMessageReadStatus(db, userId, messageId, isRead), { message_id: messageId, is_read: readStatus });
            assert.match(calls[0].sql, /^SELECT e\.id[\s\S]+WHERE e\.message_id = \? AND uea\.user_id = \?/);
            assert.match(calls[1].sql, /^INSERT OR REPLACE INTO email_status/);
            assert.match(calls[1].sql, /LEFT JOIN email_status es ON es\.email_id = e\.id AND es\.user_id = \?/);
            assert.match(calls[1].sql, /WHERE e\.message_id = \? AND uea\.user_id = \?/);
            assert.match(calls[1].sql, /es\.id,[\s\S]+ELSE es\.is_starred END,[\s\S]+ELSE es\.is_archived END,[\s\S]+es\.notes, COALESCE\(es\.created_at, CURRENT_TIMESTAMP\)/);
            assert.deepEqual(calls.map(({ params }) => params), [[messageId, userId], [userId, readStatus, userId, messageId, userId]]);
        });
    }

    it('rejects unauthenticated calls and invalid message ids before querying D1', async () => {
        const { db, calls } = createDb(() => []);
        assert.deepEqual(await setMessageReadStatus(db, '', messageId, true), { error: 'Sign in is required.' });
        assert.deepEqual(await deleteMessage(db, '', messageId), { error: 'Sign in is required.' });
        for (const invalidId of ['', 'x'.repeat(2001)]) {
            assert.deepEqual(await setMessageReadStatus(db, userId, invalidId, false), { error: 'Email not found.' });
            assert.deepEqual(await deleteMessage(db, userId, invalidId), { error: 'Email not found.' });
        }
        assert.equal(calls.length, 0);
    });

    it('does not write or delete when the message is missing or owned by another user', async () => {
        const { db, calls } = createDb(() => []);
        assert.deepEqual(await setMessageReadStatus(db, userId, messageId, true), { error: 'Email not found.' });
        assert.deepEqual(await deleteMessage(db, userId, messageId), { error: 'Email not found.' });
        assert.equal(calls.length, 2);
        for (const { sql, params } of calls) {
            assert.match(sql, /^SELECT e\.id[\s\S]+WHERE e\.message_id = \? AND uea\.user_id = \?/);
            assert.deepEqual(params, [messageId, userId]);
        }
    });

    it('returns not found if the message disappears before the status write', async () => {
        const { db } = createDb((sql) => sql.startsWith('SELECT') ? [{ id: 7 }] : { meta: { changes: 0 } });
        assert.deepEqual(await setMessageReadStatus(db, userId, messageId, true), { error: 'Email not found.' });
    });

    it('returns a status update error when D1 throws', async () => {
        const { db } = createDb((sql) => {
            if (sql.startsWith('SELECT')) return [{ id: 7 }];
            throw new Error('d1 down');
        });
        assert.deepEqual(await setMessageReadStatus(db, userId, messageId, true), { error: 'Could not update message status.' });
    });

    it('batches only the owned message and its status and tag relations in order', async (t) => {
        const { db, calls } = createDb((sql) => sql.startsWith('SELECT') ? [{ id: 7 }] : { meta: { changes: 1 } });
        const batch = t.mock.method(db, 'batch');
        assert.deepEqual(await deleteMessage(db, userId, messageId), { deleted: true, message_id: messageId });
        assert.equal(batch.mock.callCount(), 1);
        assert.deepEqual(calls.map(({ sql }) => sql.replace(/\s+/g, ' ')), [
            'SELECT e.id FROM emails e JOIN user_email_addresses uea ON e.user_email_id = uea.id WHERE e.message_id = ? AND uea.user_id = ?',
            'DELETE FROM email_tag_relations WHERE email_id IN (SELECT e.id FROM emails e JOIN user_email_addresses uea ON e.user_email_id = uea.id WHERE e.message_id = ? AND uea.user_id = ?)',
            'DELETE FROM email_status WHERE user_id = ? AND email_id IN (SELECT e.id FROM emails e JOIN user_email_addresses uea ON e.user_email_id = uea.id WHERE e.message_id = ? AND uea.user_id = ?)',
            'DELETE FROM emails WHERE message_id = ? AND user_email_id IN (SELECT id FROM user_email_addresses WHERE user_id = ?)',
        ]);
        assert.deepEqual(calls.map(({ params }) => params), [
            [messageId, userId], [messageId, userId], [userId, messageId, userId], [messageId, userId],
        ]);
    });

    it('returns not found when the email delete changes no rows', async () => {
        const { db } = createDb((sql) => sql.startsWith('SELECT') ? [{ id: 7 }] : { meta: { changes: 0 } });
        assert.deepEqual(await deleteMessage(db, userId, messageId), { error: 'Email not found.' });
    });

    it('returns a delete error when the batch throws', async () => {
        const { db } = createDb(() => [{ id: 7 }]);
        db.batch = async () => { throw new Error('d1 down'); };
        assert.deepEqual(await deleteMessage(db, userId, messageId), { error: 'Could not delete email.' });
    });
});

function compactSql(sql: string): string {
    return sql.replace(/\s+/g, ' ').trim();
}

describe('waitForMessage', () => {
    const userId = 'user_owner';
    const mailboxId = 7;

    function arrivedMessage() {
        return {
            id: 11,
            message_id: 'msg-new',
            subject: 'Verify',
            sender: 'sender@example.test',
            sender_name: 'Sender',
            cc: '',
            body_text: 'Please verify your email address.',
            body_html: '<p>Your verification code is <b>948201</b></p><a href="https://example.com/verify?token=abc">Go</a>',
            received_at: '2026-01-03T00:00:02.000Z',
            is_read: 0,
        };
    }

    it('does not read a mailbox the user does not own', async () => {
        const sleeps: number[] = [];
        const { db, calls } = createDb(() => []);
        const result = await waitForMessage(db, userId, 2, {
            timeoutMs: MAX_WAIT_MS,
            sleep: async (ms) => { sleeps.push(ms); },
        });
        assert.deepEqual(result, { error: 'Mailbox not found.' });
        assert.equal(calls.length, 1);
        assert.match(calls[0].sql, /user_email_addresses/);
        assert.doesNotMatch(calls[0].sql, /DELETE|UPDATE|INSERT/i);
        assert.deepEqual(calls[0].params, [userId, 2]);
        assert.equal(sleeps.length, 0);
    });

    it('rejects an unauthenticated wait before querying', async () => {
        const { db, calls } = createDb(() => []);
        assert.deepEqual(await waitForMessage(db, '', mailboxId, { timeoutMs: 0 }), { error: 'Sign in is required.' });
        assert.deepEqual(await waitForMessage(db, userId, 0, { timeoutMs: 0 }), { error: 'Mailbox not found.' });
        assert.equal(calls.length, 0);
    });

    it('does not follow a cursor outside this mailbox', async () => {
        const { db, calls } = createDb((sql) => {
            if (compactSql(sql).startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            since: 'msg-other-user',
            timeoutMs: MAX_WAIT_MS,
            sleep: async () => { throw new Error('should not wait'); },
        });
        assert.deepEqual(result, { error: 'Cursor not found.' });
        assert.equal(calls.length, 2);
        assert.match(calls[1].sql, /e\.message_id = \?/);
        assert.match(calls[1].sql, /uea\.user_id = \?/);
        assert.match(calls[1].sql, /uea\.id = \?/);
        assert.deepEqual(calls[1].params, ['msg-other-user', userId, mailboxId]);
        assert.equal(calls.some((call) => /body_text|body_html/.test(call.sql)), false);
    });

    it('returns a timeout result when no newer message arrives', async () => {
        let now = 0;
        const sleeps: number[] = [];
        const { db, calls } = createDb((sql, params) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            if (compact.includes('ORDER BY e.id DESC')) return [{ id: 4, message_id: 'msg-old' }];
            if (compact.includes('e.id > ?')) {
                if (!params.includes(userId) || !params.includes(mailboxId)) {
                    return [{
                        id: 99,
                        message_id: 'msg-leak',
                        subject: 'Other',
                        sender: 'other@example.test',
                        sender_name: 'Other',
                        cc: '',
                        body_text: 'SECRET CODE 999999',
                        body_html: '',
                        received_at: '2026-01-04T00:00:00.000Z',
                        is_read: 0,
                    }];
                }
                return [];
            }
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            timeoutMs: 2_500,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms);
                now += ms;
            },
        });
        assert.deepEqual(result, { timed_out: true, mailbox_id: mailboxId, since: 'msg-old' });
        assert.equal('error' in result, false);
        assert.equal(JSON.stringify(result).includes('SECRET'), false);
        assert.deepEqual(sleeps, [WAIT_POLL_INTERVAL_MS, WAIT_POLL_INTERVAL_MS, 500]);
        const polls = calls.filter((call) => call.sql.includes('e.id > ?'));
        assert.equal(polls.length, 4);
        for (const poll of polls) {
            assert.match(poll.sql, /uea\.user_id = \?/);
            assert.match(poll.sql, /es\.user_id = \?/);
            assert.deepEqual(poll.params, [userId, mailboxId, userId, 4]);
        }
    });

    it('returns a message stored before the call when since points at the previous message', async () => {
        const sleeps: number[] = [];
        const { db } = createDb((sql, params) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            if (compact.includes('e.message_id = ?')) {
                assert.deepEqual(params, ['msg-old', userId, mailboxId]);
                return [{ id: 10 }];
            }
            if (compact.includes('e.id > ?')) {
                assert.deepEqual(params, [userId, mailboxId, userId, 10]);
                return [arrivedMessage()];
            }
            throw new Error(`unexpected sql ${compact}`);
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            since: 'msg-old',
            timeoutMs: MAX_WAIT_MS,
            now: () => 0,
            sleep: async (ms) => { sleeps.push(ms); },
        });
        assert.deepEqual(sleeps, []);
        assert.deepEqual(result, {
            timed_out: false,
            mailbox_id: mailboxId,
            since: 'msg-new',
            message: {
                message_id: 'msg-new',
                subject: 'Verify',
                sender: 'sender@example.test',
                senderName: 'Sender',
                cc: '',
                content: 'Please verify your email address.',
                received_at: '2026-01-03T00:00:02.000Z',
                is_read: 0,
            },
            verification: {
                codes: ['948201'],
                links: ['https://example.com/verify?token=abc'],
            },
        });
    });

    it('includes an already stored message when since is the empty cursor from an empty mailbox', async () => {
        const { db, calls } = createDb((sql, params) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            if (compact.includes('e.id > ?')) {
                assert.equal(params.at(-1), 0);
                return [arrivedMessage()];
            }
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            since: '',
            timeoutMs: 0,
            sleep: async () => { throw new Error('should not sleep'); },
        });
        assert.equal('timed_out' in result && result.timed_out, false);
        assert.equal('since' in result && result.since, 'msg-new');
        assert.equal(calls.some((call) => call.sql.includes('ORDER BY e.id DESC')), false);
    });

    it('ignores messages already stored when since is omitted', async () => {
        const { db } = createDb((sql, params) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            if (compact.includes('ORDER BY e.id DESC')) return [{ id: 11, message_id: 'msg-already' }];
            if (compact.includes('e.id > ?')) {
                if (params.at(-1) !== 11) return [arrivedMessage()];
                return [];
            }
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            timeoutMs: 0,
            sleep: async () => { throw new Error('should not sleep'); },
        });
        assert.deepEqual(result, { timed_out: true, mailbox_id: mailboxId, since: 'msg-already' });
    });

    it('returns a message that arrives on a later poll', async () => {
        let now = 0;
        let polls = 0;
        const { db } = createDb((sql) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            if (compact.includes('ORDER BY e.id DESC')) return [{ id: 3, message_id: 'msg-old' }];
            if (compact.includes('e.id > ?')) {
                polls += 1;
                return polls < 3 ? [] : [arrivedMessage()];
            }
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            timeoutMs: 10_000,
            now: () => now,
            sleep: async (ms) => { now += ms; },
        });
        assert.equal(polls, 3);
        assert.equal('timed_out' in result && result.timed_out, false);
        assert.equal('message' in result && result.message.message_id, 'msg-new');
        assert.ok(now >= WAIT_POLL_INTERVAL_MS * 2);
    });

    it('does not wait longer than the safe maximum', async () => {
        let now = 0;
        const sleeps: number[] = [];
        const { db } = createDb((sql) => {
            const compact = compactSql(sql);
            if (compact.startsWith('SELECT id FROM user_email_addresses')) return [{ id: mailboxId }];
            return [];
        });
        const result = await waitForMessage(db, userId, mailboxId, {
            timeoutMs: 120_000,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms);
                now += ms;
            },
        });
        assert.deepEqual(result, { timed_out: true, mailbox_id: mailboxId, since: '' });
        assert.equal(sleeps.reduce((total, ms) => total + ms, 0), MAX_WAIT_MS);
        assert.ok(sleeps.every((ms) => ms <= WAIT_POLL_INTERVAL_MS));
    });

    it('returns a read error when a wait query throws', async () => {
        const { db } = createDb(() => { throw new Error('d1 down'); });
        assert.deepEqual(await waitForMessage(db, userId, mailboxId, { timeoutMs: 0 }), { error: 'Could not read mail.' });
    });
});
