# Fake Mail - The free temporary email service

![](./images/fakemail.png)

📪 Website: [https://mail.fakeact.fun](https://mail.fakeact.fun)

## Fake email generator, delete emails 2 hours after receiving

This is a temporary email service that uses Cloudflare Workers to create a temporary email address and view the received email in web browser.

` /app ` - Astro ssr

` /mailbox ` - Cloudflare Worker

## Multiple email addresses

use [clerk](https://clerk.com/) to login && register

Data is stored encrypted on cloudflare D1

## Logged-in MCP

After you sign in, Fake Mail exposes its own MCP server for that Clerk user. This is the product endpoint, not [Clerk's dashboard MCP](https://mcp.clerk.com/mcp).

- Endpoint: `https://mail.fakeact.fun/mcp`
- Transport: Streamable HTTP (POST). No browser session cookie. An unauthenticated `GET` returns `401` with the same `WWW-Authenticate` Bearer challenge as a `tools/call` that has no token. `initialize` and `tools/list` still work without a token.
- Auth:
  - **Personal MCP Token (recommended for persistent connections)**: Sign in and open `/settings` to generate a personal token (`fm_...`) bound to your account (stored as a SHA-256 hash in D1 `mcp_tokens`, revocable anytime). Pass it via `Authorization: Bearer fm_...` — works across all Streamable HTTP MCP clients without OAuth popups or client registration issues.
  - **Clerk OAuth**: A client that receives `401` follows `/.well-known/oauth-protected-resource/mcp` (or `/.well-known/oauth-protected-resource`) to this site's Clerk instance, opens a browser so you can sign in and approve access, then retries with a bearer token. The token audience is the MCP URL above and the scope is `profile`. Older clients can also read `/.well-known/oauth-authorization-server`.
- Anonymous 2-hour addresses (KV `/api/get`) are not available here. Only mailboxes stored for the signed-in user are.

Connect with any MCP client that supports Streamable HTTP (with a Personal MCP Token from `/settings`):

```json
{
  "mcpServers": {
    "fakemail": {
      "url": "https://mail.fakeact.fun/mcp",
      "headers": {
        "Authorization": "Bearer fm_your_personal_mcp_token"
      }
    }
  }
}
```

Tools:

| Tool | Input | Output |
| --- | --- | --- |
| `create_mailbox` | `{ alias? }` optional remark, at most 400 characters | `{ mailbox: { id, email_address, alias, created_at } }` |
| `delete_mailbox` | `{ id }` mailbox id | `{ deleted: true, id }` |
| `list_mailboxes` | `{}` | `{ mailboxes: [{ id, email_address, alias, created_at }] }` |
| `update_mailbox_alias` | `{ id, alias }`, at most 400 characters. Use `""` to clear the alias. | `{ mailbox: { id, email_address, alias, created_at } }` |
| `list_messages` | `{ id }` mailbox id | `{ mailbox_id, messages: [{ message_id, subject, sender, senderName, cc, received_at, is_read }] }` (no body) |
| `get_message` | `{ message_id }` | `{ message: { message_id, subject, sender, senderName, cc, content, received_at, is_read } }` |
| `set_message_read_status` | `{ message_id, is_read }`. Use `true` for read and `false` for unread. | `{ message_id, is_read }` with `1` for read and `0` for unread. |
| `delete_message` | `{ message_id }` | `{ deleted: true, message_id }`. Permanently removes the message, its status, and its tag associations. |
| `wait_for_message` | `{ id, since?, timeout_ms? }`. `id` is the mailbox id. `since` is a `message_id` already seen, or `""` when `list_messages` was empty. Omit `since` to ignore mail already stored. `timeout_ms` defaults to 20000 and is capped at 25000. | `{ timed_out, mailbox_id, since, message?, verification? }`. A timeout is `{ timed_out: true, mailbox_id, since }` and is not an error. A message has the same fields as `get_message`, plus `verification: { codes, links }`. |

`create_mailbox` generates the address the same way as `POST /api/generate` (`word.word` + a number from 0 to 999 + `@fakeact.fun`). It does not accept a custom local-part. A user can have at most 5 mailboxes. `delete_mailbox` removes a mailbox only when `user_email_addresses.user_id` is the signed-in user, and also deletes that mailbox's `emails`, `email_status`, and `email_tag_relations` rows. `content` is the plain-text body when the message has one, otherwise the HTML body. The same fields are returned by `GET /api/getMails`. `get_message` does not mark the message read.

`wait_for_message` polls one mailbox owned by the caller until a new row is stored or the wait ends. The safe maximum is 25 seconds. A Workers HTTP request has no hard wall-clock limit while the client stays connected, and time spent waiting on D1 does not count as CPU time, but the MCP client default request timeout is 60 seconds. A Workers Free invocation can also make only 50 fetch subrequests and 1,000 internal subrequests such as D1. The tool checks about once a second, so a full wait is about 26 D1 reads plus the ownership check, and it returns before a client abandons the call. Pass `since` from before you trigger an email: the newest `message_id` from `list_messages`, or `""` when that list was empty. A message inserted after that cursor is returned even if it arrived before this call. Omit `since` to take a snapshot when the call starts and ignore mail already stored. The `since` in the result is the cursor for the next call, including after a timeout. `verification.codes` and `verification.links` are candidates read from the subject, the plain-text body, and the HTML body, including a code labeled 验证码, 校验码, 动态码, or 确认码. When several look plausible, each of them is returned. The tool does not mark the message read.

The signed-in settings page shows the URL for the deployment you are on and a prompt you can copy into an AI agent (Cursor, Claude, ChatGPT, or another MCP client). For local development, set `MCP_RESOURCE_URL` to the exact dev URL, such as `http://localhost:4321/mcp`, in `app/.env` or the worker vars. The production default is `https://mail.fakeact.fun/mcp`.

Before clients can finish sign-in on a deployed site, add that exact URL once in the Clerk Dashboard for the same Clerk application this site uses: Agents → MCP servers → Add MCP server. That turns on the `aud` claim. Allow public clients if the dashboard asks. No new Cloudflare secret is required when `PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` are already set.

## License

Fake Mail is licensed under the [MIT License](https://github.com/CH563/fakemail/blob/main/LICENSE).