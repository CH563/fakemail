import { isClerkAuthInfo } from '@clerk/mcp-tools/hono';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
    MAX_WAIT_MS, createMailbox, deleteMailbox, deleteMessage, getMessage, isMailError, listMailboxes, listMessages,
    setMessageReadStatus, updateMailboxAlias, waitForMessage, type MailDb,
} from './mail';

const mailboxSchema = z.object({
    id: z.number().int(),
    email_address: z.string(),
    alias: z.string(),
    created_at: z.string(),
});

const summarySchema = z.object({
    message_id: z.string(),
    subject: z.string(),
    sender: z.string(),
    senderName: z.string(),
    cc: z.string(),
    received_at: z.string(),
    is_read: z.number().int(),
});

const messageSchema = summarySchema.extend({
    content: z.string().describe('Message body. Plain text when the message has one, otherwise HTML. Same field as GET /api/getMails.'),
});

const verificationSchema = z.object({
    codes: z.array(z.string()).describe('Candidate verification codes from the subject, plain text, and HTML.'),
    links: z.array(z.string()).describe('Candidate verification or magic links from the subject, plain text, and HTML.'),
});

type ToolContext = {
    http?: {
        authInfo?: Parameters<typeof isClerkAuthInfo>[0];
    };
};

function toolError(message: string): CallToolResult {
    return {
        isError: true,
        content: [{ type: 'text', text: message }],
    };
}

function toolJson(data: Record<string, unknown>): CallToolResult {
    return {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        structuredContent: data,
    };
}

function userIdFrom(ctx: ToolContext, authenticatedUserId?: string): string | undefined {
    if (authenticatedUserId) return authenticatedUserId;
    const authInfo = ctx.http?.authInfo;
    if (!isClerkAuthInfo(authInfo)) return undefined;
    return authInfo.extra.userId;
}

/**
 * Stateless MCP server for one request. Tools use the signed-in user's D1 mail.
 */
export function createMailMcpServer(db: MailDb, authenticatedUserId?: string): McpServer {
    const server = new McpServer(
        { name: 'fakemail', version: '1.0.0' },
        {
            instructions:
                'Fake Mail MCP for the signed-in user at mail.fakeact.fun. create_mailbox adds one generated @fakeact.fun address (maximum 5, optional alias), list_mailboxes lists addresses, update_mailbox_alias edits or clears a remark, and delete_mailbox deletes a mailbox and its messages. list_messages lists messages by mailbox id, and get_message reads the body by message_id without changing its read status. set_message_read_status marks a message as read or unread, and delete_message permanently removes a message. wait_for_message waits up to 25 seconds for the next message in one mailbox and returns verification codes and links from the subject, plain text, and HTML. Pass since so a message that arrived just before the wait is not missed. A timeout is timed_out true, not an error. Custom address prefixes and anonymous 2-hour addresses are unsupported.',
        },
    );

    server.registerTool(
        'create_mailbox',
        {
            title: 'Create mailbox',
            description:
                'Creates one temporary mailbox for the signed-in user and returns it, including id, email_address, alias, and created_at. The address is generated (two short words, a dot, a number, @fakeact.fun). A custom local-part is not accepted. alias is an optional remark of at most 400 characters. At most 5 mailboxes.',
            inputSchema: z.object({
                alias: z.string().max(400).optional().describe('Optional remark. At most 400 characters.'),
            }),
            outputSchema: z.object({ mailbox: mailboxSchema }),
        },
        async ({ alias }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in with Clerk to read your mailboxes.');
            const result = await createMailbox(db, userId, alias);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'delete_mailbox',
        {
            title: 'Delete mailbox',
            description:
                'Deletes one mailbox owned by the signed-in user, including its messages, their status, and their tag relations. Refuses a mailbox that user does not own.',
            inputSchema: z.object({
                id: z.number().int().positive().describe('Mailbox id from list_mailboxes.'),
            }),
            outputSchema: z.object({
                deleted: z.literal(true),
                id: z.number().int(),
            }),
        },
        async ({ id }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in with Clerk to read your mailboxes.');
            const result = await deleteMailbox(db, userId, id);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'update_mailbox_alias',
        {
            title: 'Update mailbox alias',
            description:
                'Updates the remark or alias of a mailbox owned by the signed-in user. The alias can be at most 400 characters, and an empty string clears it. Refuses a mailbox that user does not own.',
            inputSchema: z.object({
                id: z.number().int().positive().describe('Mailbox id from list_mailboxes.'),
                alias: z.string().max(400).describe('New remark/alias for the mailbox (empty string clears it). At most 400 characters.'),
            }),
            outputSchema: z.object({ mailbox: mailboxSchema }),
        },
        async ({ id, alias }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in is required.');
            const result = await updateMailboxAlias(db, userId, id, alias);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'list_mailboxes',
        {
            title: 'List mailboxes',
            description:
                'Lists the signed-in user\'s temporary email addresses. Each mailbox has id, email_address, alias, and created_at.',
            inputSchema: z.object({}),
            outputSchema: z.object({ mailboxes: z.array(mailboxSchema) }),
        },
        async (_args, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in with Clerk to read your mailboxes.');
            const result = await listMailboxes(db, userId);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'list_messages',
        {
            title: 'List messages',
            description:
                'Lists messages in one of the signed-in user\'s mailboxes, newest first, without bodies. Use the returned message_id with get_message to read a body.',
            inputSchema: z.object({
                id: z.number().int().positive().describe('Mailbox id from list_mailboxes.'),
            }),
            outputSchema: z.object({
                mailbox_id: z.number().int(),
                messages: z.array(summarySchema),
            }),
        },
        async ({ id }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in with Clerk to read your mailboxes.');
            const result = await listMessages(db, userId, id);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'get_message',
        {
            title: 'Get message',
            description:
                'Returns one message owned by the signed-in user, including the body in content. Does not change read status.',
            inputSchema: z.object({
                message_id: z.string().min(1).max(2000).describe('message_id from list_messages.'),
            }),
            outputSchema: z.object({ message: messageSchema }),
        },
        async ({ message_id }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in with Clerk to read your mailboxes.');
            const result = await getMessage(db, userId, message_id);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'set_message_read_status',
        {
            title: 'Set message read status',
            description:
                'Marks one message owned by the signed-in user as read (is_read: true) or unread (is_read: false).',
            inputSchema: z.object({
                message_id: z.string().min(1).max(2000).describe('message_id from list_messages.'),
                is_read: z.boolean().describe('true to mark as read, false to mark as unread.'),
            }),
            outputSchema: z.object({
                message_id: z.string(),
                is_read: z.union([z.literal(0), z.literal(1)]),
            }),
        },
        async ({ message_id, is_read }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in is required.');
            const result = await setMessageReadStatus(db, userId, message_id, is_read);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'delete_message',
        {
            title: 'Delete message',
            description:
                'Permanently deletes one message owned by the signed-in user, including its status and tag relations. Refuses a message that user does not own.',
            inputSchema: z.object({
                message_id: z.string().min(1).max(2000).describe('message_id from list_messages.'),
            }),
            outputSchema: z.object({
                deleted: z.literal(true),
                message_id: z.string(),
            }),
        },
        async ({ message_id }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in is required.');
            const result = await deleteMessage(db, userId, message_id);
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    server.registerTool(
        'wait_for_message',
        {
            title: 'Wait for message',
            description:
                `Waits for the next message in one mailbox owned by the signed-in user. Pass since as a message_id already seen, or as an empty string when list_messages returned no messages, so a message that arrived before this call is still returned. Omit since to ignore mail already stored. timeout_ms defaults to 20000 and is capped at ${MAX_WAIT_MS}, which stays under the MCP client timeout and the Workers free-plan D1 subrequest budget. When no message arrives, timed_out is true and the call is not an error; call again with the returned since. verification.codes and verification.links are candidates from the subject, plain text, and HTML, including codes labeled 验证码, 校验码, 动态码, or 确认码. Does not change read status.`,
            inputSchema: z.object({
                id: z.number().int().positive().describe('Mailbox id from list_mailboxes.'),
                since: z.string().max(2000).optional().describe('message_id of the last message already seen, or an empty string when the mailbox had no messages. Omit to wait only for a message stored after this call starts.'),
                timeout_ms: z.number().int().nonnegative().max(300_000).optional().describe(`How long to wait, in milliseconds. Values above ${MAX_WAIT_MS} wait ${MAX_WAIT_MS} ms. Default 20000. Expiry is a normal timed_out result.`),
            }),
            outputSchema: z.object({
                timed_out: z.boolean(),
                mailbox_id: z.number().int(),
                since: z.string().describe('Cursor to pass as since on the next wait. A message id, or an empty string when the mailbox had no messages.'),
                message: messageSchema.optional(),
                verification: verificationSchema.optional(),
            }),
        },
        async ({ id, since, timeout_ms }, ctx) => {
            const userId = userIdFrom(ctx, authenticatedUserId);
            if (!userId) return toolError('Sign in is required.');
            const result = await waitForMessage(db, userId, id, { since, timeoutMs: timeout_ms });
            if (isMailError(result)) return toolError(result.error);
            return toolJson(result);
        },
    );

    return server;
}
