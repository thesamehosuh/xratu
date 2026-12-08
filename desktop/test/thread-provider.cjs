const http = require('node:http');
const assert = require('node:assert/strict');

async function startThreadProvider() {
    const fixture = { calls: [], errors: [], finishRead: undefined };
    const server = http.createServer(async (req, res) => {
        try {
            if (fixture.requiredKey && req.headers.authorization !== `Bearer ${fixture.requiredKey}`) {
                req.resume();
                res.writeHead(401, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Fixture key rejected' } }));
                return;
            }
            if (req.method === 'GET' && req.url === '/v1/models') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    data: [
                        {
                            id: 'fixture',
                            context_length: 128000,
                            architecture: { input_modalities: ['text', 'image'] },
                            supported_parameters: ['tools', 'reasoning'],
                            reasoning: { supported_efforts: ['low', 'medium', 'high'] },
                        },
                        {
                            id: 'other-fixture',
                            context_length: 64000,
                        },
                    ],
                }));
                return;
            }
            assert.equal(req.method, 'POST');
            assert.equal(req.url, '/v1/chat/completions');
            const parts = [];
            for await (const chunk of req) parts.push(chunk);
            const request = JSON.parse(Buffer.concat(parts));
            assert.equal(request.model, 'fixture');
            assert.equal(request.stream, true);
            const messageText = (content) => {
                if (typeof content === 'string') return content;
                if (Array.isArray(content)) {
                    return content
                        .filter((part) => part && typeof part.text === 'string')
                        .map((part) => part.text)
                        .join('\n');
                }
                return '';
            };
            const firstText = (content) => {
                if (typeof content === 'string') return content.split('\n\n[')[0].split('\n\n<')[0].trim();
                if (Array.isArray(content)) {
                    const part = content.find((p) => p && typeof p.text === 'string');
                    return part ? part.text.split('\n\n[')[0].split('\n\n<')[0].trim() : '';
                }
                return '';
            };
            const isStandaloneRuntimeNote = (msg) => {
                if (msg?.role !== 'user') return false;
                const text = messageText(msg.content).trim();
                if (text.includes('[Attached file:')) return false;
                return /^(?:<system-reminder|\[(?:Runtime|System|Task|Current task|Reminder)|Current task list:|Task list:)/i.test(text);
            };
            const realUserMessages = request.messages.filter((m) => m.role === 'user' && !isStandaloneRuntimeNote(m));
            const currentPrompt = firstText(realUserMessages.at(-1)?.content ?? request.messages.findLast((m) => m.role === 'user')?.content);
            const toolNames = request.tools.map((tool) => tool.function.name);
            if (currentPrompt === 'Try a write') {
                assert.ok(toolNames.includes('read_file'));
                assert.ok(!toolNames.includes('write_file'));
                assert.ok(!toolNames.includes('edit_file'));
                assert.ok(!toolNames.includes('run_terminal_command'));
            } else {
                assert.ok(toolNames.includes('read_file'));
                assert.ok(toolNames.includes('edit_file'));
                assert.ok(toolNames.includes('apply_patch'));
                assert.ok(toolNames.includes('write_file'));
                assert.ok(toolNames.includes('run_terminal_command'));
                assert.ok(toolNames.includes('glob_search'));
                assert.ok(toolNames.includes('grep_search'));
            }
            fixture.calls.push(request.messages);
            const write = (delta, finish_reason = null) => res.write(
                `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`,
            );
            const done = (text, usage) => {
                write({ content: text }, 'stop');
                if (usage) res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
                res.end('data: [DONE]\n\n');
            };
            const rawLast = request.messages.at(-1);
            const last = isStandaloneRuntimeNote(rawLast) && request.messages.length >= 2
                ? request.messages.at(-2)
                : rawLast;
            if (currentPrompt === 'Hold for a correction') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                write({ content: 'Working on the original prompt.\n\n' });
                return;
            }
            if (currentPrompt === 'Steer this turn' || currentPrompt === 'Queue this follow-up') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done(currentPrompt === 'Steer this turn' ? 'Responding to the correction.' : 'Responding to the queued follow-up.');
                return;
            }
            if (currentPrompt === 'Phase C1 harness check') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                if (last.role === 'user') {
                    assert.ok(toolNames.includes('update_task_list'));
                    write({ tool_calls: [{ index: 0, id: 'c1_tasks', type: 'function', function: {
                        name: 'update_task_list', arguments: JSON.stringify({ tasks: [
                            { label: 'Inspect files', status: 'completed' },
                            { label: 'Run checks', status: 'in_progress' },
                        ] }),
                    } }] }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last.tool_call_id === 'c1_tasks') {
                    assert.match(last.content, /1\/2 completed/);
                    write({ reasoning_content: 'Checking project files before editing and running commands.' });
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_read', type: 'function',
                            function: { name: 'read_file', arguments: '{"path":"src/sample.txt"}' },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last.tool_call_id === 'c1_read') {
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_cmd_1', type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo c1-first' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last.tool_call_id === 'c1_cmd_1') {
                    fixture.lastFeedback = last.content;
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_cmd_2', type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo c1-second' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last.tool_call_id === 'c1_cmd_2') {
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_cmd_3', type: 'function',
                            function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: 'echo c1-session-auto' }) },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (last.tool_call_id === 'c1_cmd_3') {
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_edit', type: 'function',
                            function: {
                                name: 'edit_file',
                                arguments: JSON.stringify({
                                    path: 'src/sample.txt',
                                    edits: [{ old_text: 'Saved in the project.', new_text: 'Updated by Phase C1.' }],
                                }),
                            },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                done('Phase C1 complete.', { prompt_tokens: 1850, completion_tokens: 120 });
                return;
            }
            if (currentPrompt === 'Start background watcher') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                if (last.role === 'user') {
                    write({
                        tool_calls: [{
                            index: 0, id: 'c1_bg_cmd', type: 'function',
                            function: {
                                name: 'run_terminal_command',
                                arguments: JSON.stringify({
                                    command: 'node -e "console.log(\'bg-ready\'); setInterval(() => {}, 1000)"',
                                    background: true,
                                }),
                            },
                        }],
                    }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                    return;
                }
                done('Background watcher started.', { prompt_tokens: 900, completion_tokens: 60 });
                return;
            }
            if (last.content === 'Authenticated prompt') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done('Authenticated reply.');
                return;
            }
            if (last.content === 'Session one' || last.content === 'Session two' || last.content === 'Follow up in session one' || last.content === 'Hold in session one') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                if (last.content === 'Hold in session one') write({ content: 'Still working in session one.' });
                else done(`Reply to ${last.content}.`);
                return;
            }
            if (typeof last.content === 'string' && last.content.includes('[Attached file:')) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done('Received the text file.');
                return;
            }
            if (Array.isArray(last.content)) {
                assert.equal(last.role, 'user');
                assert.equal(last.content[0].type, 'text');
                assert.equal(last.content[1].type, 'image_url');
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done('Received the image.');
                return;
            }
            if (last.content === 'Check image history') {
                assert.ok(request.messages.some(item => item.role === 'user' &&
                    typeof item.content === 'string' && item.content.includes('blue.png')));
                assert.ok(!request.messages.some(item => Array.isArray(item.content)));
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done('Reopened the image turn.');
                return;
            }
            if (last.role === 'tool') {
                if (last.tool_call_id === 'call_write') {
                    assert.match(last.content, /not.*available|not.*allowed|Unknown tool/i);
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    done('Write was blocked.');
                    return;
                }
                if (last.tool_call_id === 'call_edit') {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    if (/denied/.test(last.content)) done('Edit denied.');
                    else if (/changed after review/.test(last.content)) done('Edit conflicted.');
                    else { assert.match(last.content, /Updated sample.txt/); done('Edit completed.'); }
                    return;
                }
                assert.ok(last.content.includes('Saved in the project.'));
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                write({ content: 'Read the file.\n\n' });
                fixture.continueRead = (text) => write({ content: `${text}\n\n` });
                fixture.finishRead = () => done('Saved in the project.');
                return;
            }
            if (last.content === 'Inspect sample.txt') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                const sendReadTool = () => {
                    write({ tool_calls: [{
                        index: 0, id: 'call_read', type: 'function',
                        function: { name: 'read_file', arguments: '{"path":"sample.txt"}' },
                    }] }, 'tool_calls');
                    res.end('data: [DONE]\n\n');
                };
                if (fixture.deferReadTool) fixture.deferReadTool(sendReadTool);
                else sendReadTool();
                return;
            }
            if (last.content === 'Show a code sample') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                done('**نمونه کد**\n\n```ts\nconst file = "sample.txt";\n```\n\n' +
                    Array.from({ length: 20 }, (_entry, index) => `- نمونه ${index + 1}`).join('\n'));
                return;
            }
            if (last.content === 'Try a write') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                write({ tool_calls: [{
                    index: 0, id: 'call_write', type: 'function',
                    function: { name: 'write_file', arguments: '{"path":"sample.txt","content":"changed"}' },
                }] }, 'tool_calls');
                res.end('data: [DONE]\n\n');
                return;
            }
            if (typeof last.content === 'string' && last.content.startsWith('Replace sample.txt')) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                write({ tool_calls: [{
                    index: 0, id: 'call_edit', type: 'function',
                    function: { name: 'write_file', arguments: JSON.stringify({ path: 'sample.txt', new_content: 'Edited text.\n' }) },
                }] }, 'tool_calls');
                res.end('data: [DONE]\n\n');
                return;
            }
            assert.ok(request.messages.some((item) => item.content === 'Inspect sample.txt'));
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            write({ content: `Partial reply for ${last.content}\n\n` });
            fixture.streamClosed = new Promise(resolve => res.once('close', resolve));
        } catch (error) {
            fixture.errors.push(error);
            if (!res.headersSent) res.writeHead(400);
            res.end();
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    fixture.url = `http://127.0.0.1:${server.address().port}/v1`;
    fixture.close = () => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
    });
    return fixture;
}

module.exports = { startThreadProvider };
