/**
 * Verification hints for one message. Codes and links are candidates: when
 * several look plausible, all of them are returned.
 */

const MAX_CANDIDATES = 10;
const MAX_SCAN_CHARS = 100_000;

const HREF_RE = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const SKIP_LINK = /unsubscribe|email-preferences|privacy|\/terms(?:\/|$|\?)|tracking|open\.gif|logo/i;
const ASSET_PATH = /\.(?:png|jpe?g|gif|svg|webp|ico|css|js)(?:$|\?)/i;
const LINK_HINT = /verify|verification|confirm|magic|one[-_]?time|password|reset|activate|activation|sign[-_]?in|login|otp|validate/i;

const LABELED_CODES = [
    /(?<![A-Za-z])(?:verification|security|login|sign[- ]?in|one[- ]?time|confirmation|access)\s+code\s*(?:is|:|#|-)?\s*([A-Za-z0-9]{4,8})/gi,
    /(?<![A-Za-z])(?:one[- ]?time\s+password|otp|passcode)\s*(?:is|:|#|-)?\s*([A-Za-z0-9]{4,8})/gi,
    /(?<![A-Za-z])(?:code|pin)\s*(?:is|:|#)\s*([A-Za-z0-9]{4,8})/gi,
    /(?<![A-Za-z])code\s+([A-Za-z0-9]{4,8})/gi,
    /\b([A-Za-z0-9]{4,8})\s+is your\s+(?:[\w-]+\s+){0,4}(?:code|otp|pin|password)\b/gi,
    /(?:验证码|校验码|动态码|确认码)\s*[:：为是]?\s*[【\[]?\s*([A-Za-z0-9]{4,8})(?![A-Za-z0-9])/g,
];
const STANDALONE_CODE = /(?<![A-Za-z0-9#])(\d{6})(?![A-Za-z0-9])/g;

export type VerificationHints = {
    codes: string[];
    links: string[];
};

export function extractVerification(input: {
    subject: string;
    bodyText: string;
    bodyHtml: string;
}): VerificationHints {
    const subject = clip(input.subject);
    const bodyText = clip(input.bodyText);
    const bodyHtml = clip(input.bodyHtml);
    const htmlText = htmlToText(bodyHtml);
    const sources = [subject, bodyText, htmlText].map(withoutUrls);
    return {
        codes: collectCodes(sources),
        links: collectLinks(subject, bodyText, bodyHtml, htmlText),
    };
}

function collectCodes(sources: string[]): string[] {
    const codes: string[] = [];
    const seen = new Set<string>();
    const add = (value: string) => {
        if (!isPlausibleCode(value) || codes.length >= MAX_CANDIDATES) return;
        const key = value.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        codes.push(value);
    };
    for (const source of sources) {
        for (const pattern of LABELED_CODES) {
            for (const match of allMatches(source, pattern)) add(match[1] ?? '');
        }
    }
    for (const source of sources) {
        for (const match of allMatches(source, STANDALONE_CODE)) add(match[1] ?? '');
    }
    return codes;
}

function isPlausibleCode(value: string): boolean {
    if (!/^[A-Za-z0-9]{4,8}$/.test(value)) return false;
    if (/^\d+$/.test(value)) return !/^(?:19|20)\d{2}$/.test(value);
    return /[A-Za-z]/.test(value) && /\d/.test(value);
}

function collectLinks(subject: string, bodyText: string, bodyHtml: string, htmlText: string): string[] {
    const links: string[] = [];
    const add = (raw: string) => {
        if (links.length >= MAX_CANDIDATES) return;
        const cleaned = cleanUrl(decodeHtml(raw));
        if (!cleaned || !isVerificationLink(cleaned) || links.includes(cleaned)) return;
        links.push(cleaned);
    };
    for (const match of allMatches(bodyHtml, HREF_RE)) add(match[1] ?? match[2] ?? match[3] ?? '');
    for (const source of [subject, bodyText, htmlText]) {
        for (const match of allMatches(source, URL_RE)) add(match[0] ?? '');
    }
    return links;
}

function isVerificationLink(value: string): boolean {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const haystack = `${url.hostname}${url.pathname}${url.search}`;
    if (SKIP_LINK.test(haystack) || ASSET_PATH.test(url.pathname)) return false;
    if (LINK_HINT.test(haystack)) return true;
    for (const [key, param] of url.searchParams) {
        if (/^(?:token|code|ticket|sig|oob)$/i.test(key) && param.length >= 6) return true;
        if (param.length >= 20 && /[A-Za-z]/.test(param) && /\d/.test(param)) return true;
    }
    return url.pathname.split('/').some((segment) =>
        segment.length >= 20 && /[A-Za-z]/.test(segment) && /\d/.test(segment));
}

function cleanUrl(raw: string): string | undefined {
    const trimmed = raw.trim().replace(/[),.;\]]+$/g, '');
    if (!trimmed) return undefined;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
        return url.toString();
    } catch {
        return undefined;
    }
}

function htmlToText(html: string): string {
    const stripped = html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
    return decodeHtml(stripped).replace(/\s+/g, ' ').trim();
}

function withoutUrls(value: string): string {
    return value.replace(URL_RE, ' ');
}

function decodeHtml(value: string): string {
    return value
        .replace(/&amp;/gi, '&')
        .replace(/&#(\d+);/g, (_match, digits: string) => fromCode(Number(digits)))
        .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => fromCode(parseInt(hex, 16)))
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
}

function fromCode(code: number): string {
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
    return String.fromCodePoint(code);
}

function allMatches(value: string, pattern: RegExp): RegExpMatchArray[] {
    return [...value.matchAll(new RegExp(pattern.source, pattern.flags))];
}

function clip(value: string): string {
    return value.length > MAX_SCAN_CHARS ? value.slice(0, MAX_SCAN_CHARS) : value;
}
