import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractVerification } from './verification.ts';

describe('extractVerification', () => {
    it('reads a code that exists only in the HTML body', () => {
        const result = extractVerification({
            subject: 'Verify your email',
            bodyText: '',
            bodyHtml: '<p>Your verification code is <strong>948201</strong></p>',
        });
        assert.deepEqual(result, {
            codes: ['948201'],
            links: [],
        });
    });

    it('reads a standalone code from HTML when the plain-text body has no code', () => {
        const result = extractVerification({
            subject: 'Your login',
            bodyText: 'Open this message in a browser that shows HTML.',
            bodyHtml: '<td style="font-size:32px">573920</td>',
        });
        assert.deepEqual(result.codes, ['573920']);
    });

    it('reads a code that exists only in the subject', () => {
        const result = extractVerification({
            subject: '483920 is your verification code',
            bodyText: 'Thanks for signing up.',
            bodyHtml: '<p>Thanks for signing up.</p>',
        });
        assert.deepEqual(result.codes, ['483920']);
    });

    it('returns every plausible code instead of picking one', () => {
        const result = extractVerification({
            subject: '',
            bodyText: 'Your code is 111111. If it expires, use code 222222.',
            bodyHtml: '',
        });
        assert.deepEqual(result.codes, ['111111', '222222']);
    });

    it('reads a verification link that exists only in an HTML href', () => {
        const result = extractVerification({
            subject: 'Confirm your email',
            bodyText: 'Use the button in this message.',
            bodyHtml: '<a href="https://example.com/verify?token=abc&amp;x=1">Confirm</a>',
        });
        assert.deepEqual(result.links, ['https://example.com/verify?token=abc&x=1']);
        assert.deepEqual(result.codes, []);
    });

    it('returns every plausible verification link and skips unrelated links', () => {
        const result = extractVerification({
            subject: '',
            bodyText: '',
            bodyHtml: [
                '<a href="https://example.com/verify?token=aaa">Verify</a>',
                '<a href="https://example.com/magic-link?token=bbb">Magic</a>',
                '<a href="https://example.com/unsubscribe?id=1">Unsubscribe</a>',
                '<a href="https://cdn.example.com/logo.png">Logo</a>',
            ].join(''),
        });
        assert.deepEqual(result.links, [
            'https://example.com/verify?token=aaa',
            'https://example.com/magic-link?token=bbb',
        ]);
    });

    it('reads a labeled alphanumeric code and a plain-text magic link', () => {
        const result = extractVerification({
            subject: 'Sign in',
            bodyText: 'OTP: A1B2C3\nhttps://auth.example.com/magic?token=abc123xyz',
            bodyHtml: '',
        });
        assert.deepEqual(result.codes, ['A1B2C3']);
        assert.deepEqual(result.links, ['https://auth.example.com/magic?token=abc123xyz']);
    });

    it('does not treat a year, a hex color, or the end of the word barcode as a code', () => {
        const result = extractVerification({
            subject: 'Welcome 2026',
            bodyText: 'barcode AB12',
            bodyHtml: '<style>.c{color:#948201}</style><p>Hello</p>',
        });
        assert.deepEqual(result, { codes: [], links: [] });
    });

    it('does not turn digits inside a verification link into a code', () => {
        const result = extractVerification({
            subject: '',
            bodyText: 'https://example.com/verify?token=111111222333',
            bodyHtml: '',
        });
        assert.deepEqual(result.codes, []);
        assert.deepEqual(result.links, ['https://example.com/verify?token=111111222333']);
    });
});
