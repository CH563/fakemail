import { useState } from 'react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { CopyButton } from '@/components/CopyButton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { McpTokenRecord } from '@/lib/mcp/token';

dayjs.extend(utc);

const MAX_TOKENS = 5;

type McpTokensProps = {
    mcpUrl: string;
    initialTokens: McpTokenRecord[];
};

function buildMcpConfig(mcpUrl: string, token: string): string {
    return JSON.stringify(
        {
            mcpServers: {
                fakemail: {
                    url: mcpUrl,
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                },
            },
        },
        null,
        2,
    );
}

function formatUtcTimestamp(value: string | null): string {
    if (!value) return 'Never used';
    return dayjs.utc(value).local().format('YYYY-MM-DD HH:mm:ss');
}

export function McpTokens({ mcpUrl, initialTokens = [] }: McpTokensProps) {
    const [tokens, setTokens] = useState<McpTokenRecord[]>(initialTokens);
    const [createOpen, setCreateOpen] = useState(false);
    const [tokenName, setTokenName] = useState('');
    const [creating, setCreating] = useState(false);
    const [createdToken, setCreatedToken] = useState<{ token: string; record: McpTokenRecord } | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<McpTokenRecord | null>(null);
    const [revoking, setRevoking] = useState(false);

    const handleCreate = async () => {
        setCreating(true);
        try {
            const response = await fetch('/api/mcpTokens', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: tokenName.trim() }),
            });
            const data = await response.json() as {
                code?: number;
                msg?: string;
                token?: string;
                record?: McpTokenRecord;
            };
            if (response.ok && data.code === 200 && data.token && data.record) {
                setTokens((prev) => [data.record!, ...prev]);
                setCreatedToken({ token: data.token, record: data.record });
                setTokenName('');
                setCreateOpen(false);
                toast.success('Personal MCP token created');
            } else {
                toast.error(data.msg || response.statusText || 'Failed to create token');
            }
        } catch (error) {
            console.error(error);
            toast.error('Failed to create token');
        } finally {
            setCreating(false);
        }
    };

    const handleRevoke = async () => {
        if (!revokeTarget) return;
        setRevoking(true);
        try {
            const response = await fetch('/api/mcpTokens', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: revokeTarget.id }),
            });
            const data = await response.json() as { code?: number; msg?: string };
            if (response.ok && data.code === 200) {
                const removedId = revokeTarget.id;
                setTokens((prev) => prev.filter((item) => item.id !== removedId));
                setCreatedToken((prev) => (prev?.record.id === removedId ? null : prev));
                setRevokeTarget(null);
                toast.success('MCP token revoked');
            } else {
                toast.error(data.msg || response.statusText || 'Failed to revoke token');
            }
        } catch (error) {
            console.error(error);
            toast.error('Failed to revoke token');
        } finally {
            setRevoking(false);
        }
    };

    const configSnippet = buildMcpConfig(mcpUrl, createdToken?.token ?? '<YOUR_MCP_TOKEN>');

    return (
        <div className="mt-4 border-t pt-4 dark:border-gray-700">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                        <KeyRound className="h-4 w-4" />
                        Personal MCP Tokens ({tokens.length}/{MAX_TOKENS})
                    </h3>
                    <p className="text-xs text-gray-500 mt-0.5">
                        Create a long-lived token bound to your account to connect any Streamable HTTP MCP client without OAuth popups.
                    </p>
                </div>
                <Dialog open={createOpen} onOpenChange={setCreateOpen}>
                    <DialogTrigger asChild>
                        <Button
                            type="button"
                            size="sm"
                            disabled={tokens.length >= MAX_TOKENS}
                        >
                            <Plus className="h-4 w-4" />
                            New Token
                        </Button>
                    </DialogTrigger>
                    <DialogContent className="sm:max-w-[425px]">
                        <DialogHeader>
                            <DialogTitle>Create Personal MCP Token</DialogTitle>
                            <DialogDescription>
                                Give this token a label (for example: Cursor, Claude Code, or Antigravity). The full token is shown only once.
                            </DialogDescription>
                        </DialogHeader>
                        <div className="grid gap-3 py-2">
                            <Input
                                value={tokenName}
                                onChange={(e) => setTokenName(e.target.value)}
                                placeholder="e.g. Cursor"
                                maxLength={80}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' && !creating) {
                                        e.preventDefault();
                                        void handleCreate();
                                    }
                                }}
                            />
                        </div>
                        <DialogFooter className="gap-2">
                            <Button
                                type="button"
                                variant="secondary"
                                disabled={creating}
                                onClick={() => setCreateOpen(false)}
                            >
                                Cancel
                            </Button>
                            <Button type="button" disabled={creating} onClick={handleCreate}>
                                {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                                Generate Token
                            </Button>
                        </DialogFooter>
                    </DialogContent>
                </Dialog>
            </div>

            {createdToken ? (
                <div className="mt-3 rounded-md border border-amber-400/60 bg-amber-50/70 p-3 text-xs dark:border-amber-500/40 dark:bg-amber-950/30">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-amber-900 dark:text-amber-200">
                            Copy your new token now — it won&apos;t be shown again.
                        </span>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setCreatedToken(null)}
                        >
                            Dismiss
                        </Button>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                        <code className="flex-1 break-all rounded border bg-white px-2 py-1.5 font-mono text-xs dark:border-gray-700 dark:bg-gray-950">
                            {createdToken.token}
                        </code>
                        <CopyButton text={createdToken.token} label="Copy Token" />
                    </div>
                </div>
            ) : null}

            {tokens.length > 0 ? (
                <div className="mt-3 divide-y rounded-md border dark:divide-gray-700 dark:border-gray-700">
                    {tokens.map((item) => (
                        <div
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                            <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-medium text-sm">{item.name}</span>
                                    <Badge variant="secondary" className="font-mono text-[11px]">
                                        {item.token_prefix}...
                                    </Badge>
                                </div>
                                <div className="text-gray-500 dark:text-gray-400">
                                    Created: {formatUtcTimestamp(item.created_at)} · Last used: {formatUtcTimestamp(item.last_used_at)}
                                </div>
                            </div>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                title="Revoke token"
                                onClick={() => setRevokeTarget(item)}
                            >
                                <Trash2 className="h-4 w-4 text-red-500" />
                            </Button>
                        </div>
                    ))}
                </div>
            ) : (
                <p className="mt-3 rounded-md border border-dashed px-3 py-3 text-xs text-gray-500 dark:border-gray-700">
                    No personal MCP tokens yet. Click &quot;New Token&quot; to create one for persistent MCP access.
                </p>
            )}

            <div className="mt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold">
                        MCP Client Config {createdToken ? '(ready to paste with your new token)' : '(replace placeholder with your token)'}
                    </h4>
                    <CopyButton text={configSnippet} label="Copy Config" />
                </div>
                <pre className="mt-1.5 overflow-x-auto rounded-md border bg-gray-50 p-3 text-xs leading-5 dark:border-gray-700 dark:bg-gray-950">
                    {configSnippet}
                </pre>
            </div>

            <AlertDialog open={Boolean(revokeTarget)} onOpenChange={(open) => !open && setRevokeTarget(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Revoke MCP Token?</AlertDialogTitle>
                        <AlertDialogDescription>
                            Any MCP client using <strong>{revokeTarget?.name}</strong> ({revokeTarget?.token_prefix}...) will immediately lose access to your account.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={revoking}
                            className="bg-red-600 text-white hover:bg-red-700"
                            onClick={(e) => {
                                e.preventDefault();
                                void handleRevoke();
                            }}
                        >
                            {revoking ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                            Revoke
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}
