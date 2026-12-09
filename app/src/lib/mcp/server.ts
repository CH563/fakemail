import { isClerkAuthInfo } from '@clerk/mcp-tools/hono';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
    createMailbox, deleteMailbox, deleteMessage, getMessage, isMailError, listMailboxes, listMessages,
    setMessageReadStatus, updateMailboxAlias, type MailDb,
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
                'Fake Mail MCP for the signed-in user at mail.fakeact.fun. create_mailbox adds one generated @fakeact.fun address (maximum 5, optional alias), list_mailboxes lists addresses, update_mailbox_alias edits or clears a remark, and delete_mailbox deletes a mailbox and its messages. list_messages lists messages by mailbox id, and get_message reads the body by message_id without changing its read status. set_message_read_status marks a message as read or unread, and delete_message permanently removes a message. Custom address prefixes and anonymous 2-hour addresses are unsupported.',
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

    return server;
}
