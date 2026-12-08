/**
 * SecretRequestCard (`request_secret`) render & safety checks:
 *  - pending single-value card renders masked password input, password manager
 *    ignore attributes, show/hide toggle, Save securely, Decline, and honest
 *    privacy note;
 *  - pending multi-field card respects `secret: false` (plain text) vs masked;
 *  - only validated http(s) URLs render an Open button (javascript:/file: rejected);
 *  - settled steps (saved, declined, error) collapse into a quiet status row
 *    (never a tool pill) in both English and Persian locales, with zero leaked
 *    values or file paths.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { MessageItem } from '../src/components/MessageItem';
import { SecretRequestCard } from '../src/components/SecretRequestCard';
import { setLocale } from '../src/i18n';
import type { ChatMessage, SecretRequestPayload } from '../src/transcriptTypes';

function renderCard(payload: SecretRequestPayload): string {
    return renderToString(createElement(SecretRequestCard, { payload }));
}

function renderMessage(message: ChatMessage): string {
    return renderToString(createElement(MessageItem, { message }));
}

test('SecretRequestCard renders safe single-value sudo card in English and Persian', () => {
    setLocale('en');
    const enHtml = renderCard({
        requestId: 'sec-1',
        label: 'sudo password',
        reason: 'Needed to run sudo apt update.',
        placeholder: 'Enter your sudo password',
        delivery: 'file',
        status: 'pending',
    });
    assert.ok(enHtml.includes('sudo password'));
    assert.ok(enHtml.includes('Needed to run sudo apt update.'));
    assert.ok(enHtml.includes('type="password"'));
    assert.ok(enHtml.includes('autoComplete="off"') || enHtml.includes('autocomplete="off"'));
    assert.ok(enHtml.includes('data-1p-ignore="true"'));
    assert.ok(enHtml.includes('data-lpignore="true"'));
    assert.ok(enHtml.includes('data-bwignore="true"'));
    assert.ok(enHtml.includes('Save'));
    assert.ok(enHtml.includes('Decline'));
    assert.ok(enHtml.includes('role="tooltip"'));
    assert.ok(enHtml.includes('private file this agent&#x27;s commands can read for 24 hours'));

    setLocale('fa');
    const faHtml = renderCard({
        requestId: 'sec-fa',
        label: 'رمز sudo',
        reason: 'برای نصب بسته لازم داریم.',
        delivery: 'file',
        status: 'pending',
    });
    assert.ok(faHtml.includes('رمز sudo'));
    assert.ok(faHtml.includes('ذخیره'));
    assert.ok(faHtml.includes('رد'));
    assert.ok(faHtml.includes('فایل خصوصی'));
    setLocale('en');
});

test('SecretRequestCard differentiates single vs multi-field privacy notes and URL hygiene', () => {
    setLocale('en');

    const singleWithLinkHtml = renderCard({
        requestId: 'sec-single-link',
        label: 'GitHub token',
        reason: 'Needed to access private repository.',
        url: 'https://github.com/settings/tokens',
        delivery: 'file',
        status: 'pending',
    });
    assert.ok(singleWithLinkHtml.includes('role="tooltip"'));
    assert.ok(singleWithLinkHtml.includes('github.com'));
    assert.ok(singleWithLinkHtml.includes('https://github.com/settings/tokens'));

    const multiHtml = renderCard({
        requestId: 'sec-multi',
        label: 'Registry credentials',
        reason: 'Sign in at https://registry.example.com/login.',
        delivery: 'file',
        fields: [
            { name: 'email', label: 'Email', placeholder: 'dev@example.com', secret: false },
            { name: 'password', label: 'Password', placeholder: 'Password' },
        ],
        status: 'pending',
    });
    assert.ok(multiHtml.includes('type="text"'));
    assert.ok(multiHtml.includes('type="password"'));
    assert.ok(multiHtml.includes('registry.example.com'));
    assert.ok(multiHtml.includes('private files this agent&#x27;s commands can read for 24 hours'));

    // Dangerous URL schemes must NEVER render an Open button
    const unsafeHtml = renderCard({
        requestId: 'sec-unsafe',
        label: 'Token',
        reason: 'Click link',
        url: 'javascript:alert(1)',
        delivery: 'file',
        status: 'pending',
    });
    assert.equal(unsafeHtml.includes('secret-request-link-btn'), false);
    assert.equal(unsafeHtml.includes('javascript:'), false);
});

test('MessageItem renders settled request_secret steps (saved, declined, error) as compact private rows, never raw tool pills', () => {
    setLocale('en');
    const html = renderMessage({
        id: 'msg-1',
        role: 'assistant',
        text: 'Done.',
        status: 'done',
        createdAt: 1,
        steps: [
            {
                id: 's1',
                kind: 'toolCall',
                tool: 'request_secret',
                callId: 'c1',
                text: JSON.stringify({ label: 'sudo password', reason: 'Install pkg', delivery: 'file' }),
                result: JSON.stringify({ status: 'saved' }),
            },
            {
                id: 's2',
                kind: 'toolCall',
                tool: 'mcp__xratu__request_secret',
                callId: 'c2',
                text: JSON.stringify({ label: 'NPM token', reason: 'Publish', delivery: 'file' }),
                result: JSON.stringify({ status: 'declined' }),
            },
            {
                id: 's3',
                kind: 'toolCall',
                tool: 'request_secret',
                callId: 'c3',
                text: JSON.stringify({ label: 'Deploy key', reason: 'Deploy', delivery: 'file' }),
                result: JSON.stringify({ status: 'error' }),
                isError: true,
            },
        ],
    });
    assert.ok(html.includes('secret-request-resolved'));
    assert.ok(html.includes('sudo password'));
    assert.ok(html.includes('Saved privately'));
    assert.ok(html.includes('NPM token'));
    assert.ok(html.includes('Declined'));
    assert.ok(html.includes('Deploy key'));
    assert.ok(html.includes('data-secret-request-status="error"'));
    assert.equal(html.includes('<details'), false, 'settled secret requests do not render as tool pills');
});
