/**
 * Integration Tests for Streaming SSE API Endpoint
 * Tests POST /api/chat/stream for SSE headers, events, and authentication
 */

const request = require('supertest');
const http = require('http');

// Mock chatService before requiring app
jest.mock('../../src/services/chatService');
jest.mock('../../src/services/chat/modelUnavailability', () => ({
    explainModelUnavailability: jest.fn(async (error) => ({
        model: error.model,
        tried: { hostKey: 'tertiary', name: 'inference-b' },
        installedOn: [{
            hostKey: 'primary',
            name: 'inference-a',
            status: 'benchmarking',
            unavailableBecause: 'reserved by a benchmark claim'
        }],
        unknownHosts: [],
        message: `Model ${error.model} is installed on inference-a (primary), which is currently reserved by a benchmark claim.`
    }))
}));

// Auth was stripped from core. With no auth context, getUserId(res) returns
// the default userId 'default'. Tests below assert that behavior.

const chatService = require('../../src/services/chatService');
const Conversation = require('../../models/Conversation');

// Load app after mocks
const { app } = require('../../src/app');

/**
 * Helper to parse SSE events from a stream
 * Handles chunked data and processes remaining buffer on end
 */
function createSSEParser(eventHandlers = {}) {
    let text = '';

    const processEvents = (data) => {
        text += data;
        const parts = text.split('\n\n');
        text = parts.pop() || ''; // Keep incomplete part

        parts.forEach(part => {
            if (!part.trim()) return;

            // Extract event type and data
            const eventMatch = part.match(/event: (\w+)/);
            const dataMatch = part.match(/data: ({.*})/);

            if (eventMatch && dataMatch) {
                const eventType = eventMatch[1];
                try {
                    const eventData = JSON.parse(dataMatch[1]);
                    if (eventHandlers[eventType]) {
                        eventHandlers[eventType](eventData);
                    }
                    if (eventHandlers.onAny) {
                        eventHandlers.onAny(eventType, eventData);
                    }
                } catch (e) {
                    // Ignore parse errors
                }
            }
        });
    };

    const flush = () => {
        // Process any remaining complete events in the buffer
        if (text.trim()) {
            processEvents('\n\n'); // Force processing of remaining text
        }
    };

    return { processEvents, flush };
}

describe('POST /api/chat/stream - Streaming SSE Endpoint', () => {

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('1. SSE Headers and Format', () => {
        it.each([[undefined, undefined], ['false', false], ['true', true]])('preserves omitted and explicit legacy RAG query choices (%s)', async (queryValue, expected) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onComplete }) => onComplete({ response: 'Synthetic', conversationId: 'conv123' }));
            const query = { model: 'llama2', message: 'Synthetic question' };
            if (queryValue !== undefined) query.useRag = queryValue;
            await request(app).get('/api/chat/stream').query(query).expect(200);
            expect(chatService.handleChatRequestStream).toHaveBeenCalledWith(expect.objectContaining({ useRag: expected }));
        });

        it('keeps the Playground spoken projection separate in SSE and JSON responses', async () => {
            const input = { model: 'fixture', message: 'Explain', channel: 'voice', voiceLanguage: 'en' };
            const result = { response: 'Summary.\nDetails.', speech: 'Summary.' };
            chatService.handleChatRequestStream = jest.fn(async ({ onToken, onSpeech, onComplete }) => {
                onSpeech({ content: result.speech });
                onSpeech({ end: true });
                onToken(result.response);
                onComplete(result);
            });
            const stream = await request(app).post('/api/chat/stream').send(input).expect(200);
            expect(chatService.handleChatRequestStream.mock.calls[0][0].conversationFeatures.playgroundVoice).toBe('en');
            const events = [];
            createSSEParser({ onAny: (kind, data) => events.push([kind, data]) }).processEvents(stream.text);
            expect(events.filter(([kind]) => kind === 'speech')).toEqual([
                ['speech', { content: result.speech }], ['speech', { end: true }]
            ]);
            expect(events).toContainEqual(['token', { content: result.response }]);
            expect(events.at(-1)).toEqual(['done', expect.objectContaining(result)]);
            chatService.handleChatRequest = jest.fn(async () => result);
            const json = await request(app).post('/api/chat').send(input).expect(200);
            expect(chatService.handleChatRequest.mock.calls[0][0].conversationFeatures.playgroundVoice).toBe('en');
            expect(json.body.data).toMatchObject(result);
        });

        it('should return SSE headers', async () => {
            chatService.handleChatRequestStream = jest.fn(async ({ onComplete }) => {
                onComplete({ response: 'Test', conversationId: 'conv123' });
            });

            const response = await request(app)
                .post('/api/chat/stream')
                .send({
                    model: 'llama2',
                    message: 'Hello'
                });

            expect(response.headers['content-type']).toContain('text/event-stream');
            expect(response.headers['cache-control']).toBe('no-cache');
            expect(response.headers['connection']).toBe('keep-alive');
        });

        it('should return SSE headers for GET requests', async () => {
            chatService.handleChatRequestStream = jest.fn(async ({ onComplete }) => {
                onComplete({ response: 'Test', conversationId: 'conv123' });
            });

            const payload = Buffer.from(JSON.stringify({ model: 'llama2', message: 'Hello' })).toString('base64');

            const response = await request(app)
                .get('/api/chat/stream')
                .query({ payload });

            expect(response.headers['content-type']).toContain('text/event-stream');
            expect(response.headers['cache-control']).toBe('no-cache');
            expect(response.headers['connection']).toBe('keep-alive');
        });

        it('should stream token events progressively', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onToken, onComplete }) => {
                onToken('Hello');
                onToken(' world');
                onToken('!');
                onComplete({ response: 'Hello world!', conversationId: 'conv123' });
            });

            const tokens = [];

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: token')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) tokens.push(JSON.parse(match[1]).content);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { tokens });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(tokens).toEqual(['Hello', ' world', '!']);
                    done();
                });
        }, 10000);

        it('should relay the settled route before the tokens', (done) => {
            const route = { model: 'fixture-deep', target: 'http://192.0.2.66:11434', routing: { routedModel: 'fixture-deep', routedHost: 'primary', taskType: 'deep_reasoning' } };
            chatService.handleChatRequestStream = jest.fn(async ({ onRoute, onToken, onComplete }) => {
                onRoute(route);
                onToken('Hello');
                onComplete({ response: 'Hello', conversationId: 'conv123' });
            });

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'auto', taskType: 'deep_reasoning', message: 'Test' })
                .buffer(true)
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => { text += chunk.toString(); });
                    res.on('end', () => callback(null, text));
                })
                .end((err, res) => {
                    if (err) return done(err);
                    const frames = res.body.split('\n\n').filter(frame => frame.startsWith('event: '));
                    expect(frames.map(frame => frame.match(/event: ([\w-]+)/)[1])).toEqual(['route', 'token', 'done']);
                    expect(JSON.parse(frames[0].match(/data: (.*)/)[1])).toEqual(route);
                    done();
                });
        }, 10000);

        it('should emit done event with conversationId and messageId', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onToken, onComplete }) => {
                onToken('Response');
                onComplete({
                    response: 'Response',
                    conversationId: 'conv456',
                    messageId: 'msg789',
                    stats: { eval_count: 10 },
                    ragSources: []
                });
            });

            let doneEvent = null;

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: done')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) doneEvent = JSON.parse(match[1]);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { doneEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(doneEvent).toMatchObject({
                        conversationId: 'conv456',
                        messageId: 'msg789',
                        stats: { eval_count: 10 }
                    });
                    done();
                });
        }, 10000);
    });

    describe('2. Error Handling', () => {
        it('should emit error event on invalid model', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onError }) => {
                onError(new Error('Model not found'));
            });

            let errorEvent = null;

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'invalid-model', message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: error')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) errorEvent = JSON.parse(match[1]);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { errorEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(errorEvent).toMatchObject({
                        message: 'Model not found'
                    });
                    done();
                });
        }, 10000);

        it('should return 400 if message is missing', async () => {
            const response = await request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2' });

            expect(response.status).toBe(400);
            expect(response.body.message).toContain('Message is required');
        });

        it('should return 400 if model is missing and autoRoute disabled', async () => {
            const response = await request(app)
                .post('/api/chat/stream')
                .send({ message: 'Test' });

            expect(response.status).toBe(400);
            expect(response.body.message).toContain('Model is required');
        });

        it('should handle service-level errors gracefully', (done) => {
            const serviceError = new Error('Service unavailable');
            serviceError.code = 'OLLAMA_UNAVAILABLE';
            serviceError.statusCode = 503;
            chatService.handleChatRequestStream = jest.fn().mockRejectedValue(serviceError);

            let errorEvent = null;

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: error')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) errorEvent = JSON.parse(match[1]);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { errorEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(errorEvent).toBeTruthy();
                    expect(errorEvent.message).toContain('Service unavailable');
                    expect(errorEvent.code).toBe('OLLAMA_UNAVAILABLE');
                    expect(errorEvent.statusCode).toBe(503);
                    done();
                });
        }, 10000);

        it('should explain MODEL_UNAVAILABLE errors on the default streaming path', (done) => {
            const serviceError = Object.assign(new Error('model not found'), {
                code: 'MODEL_UNAVAILABLE',
                statusCode: 404,
                model: 'qwen3.8:27b-mtp-q8_0',
                upstreamUrl: 'http://internal-host:11434/api/chat'
            });
            chatService.handleChatRequestStream = jest.fn().mockRejectedValue(serviceError);

            let errorEvent = null;
            request(app)
                .post('/api/chat/stream')
                .send({ model: serviceError.model, message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        for (const part of parts) {
                            if (!part.includes('event: error')) continue;
                            const match = part.match(/data: ({.*})/);
                            if (match) errorEvent = JSON.parse(match[1]);
                        }
                    });
                    res.on('end', () => callback(null, { errorEvent }));
                })
                .end((err) => {
                    if (err) return done(err);
                    expect(errorEvent).toMatchObject({
                        code: 'MODEL_UNAVAILABLE',
                        statusCode: 404,
                        detail: {
                            tried: { hostKey: 'tertiary', name: 'inference-b' },
                            installedOn: [expect.objectContaining({ hostKey: 'primary' })],
                            unknownHosts: []
                        }
                    });
                    expect(errorEvent.message).toMatch(/reserved by a benchmark claim/);
                    expect(JSON.stringify(errorEvent.detail)).not.toContain('http://');
                    done();
                });
        }, 10000);
    });

    describe('3. Thinking Model Streams', () => {
        it('should emit thinking events separately from token events', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onThinking, onToken, onComplete }) => {
                onThinking('Analyzing...');
                onThinking(' the problem');
                onToken('Here is');
                onToken(' the answer');
                onComplete({
                    response: 'Here is the answer',
                    thinking: 'Analyzing... the problem',
                    conversationId: 'conv123'
                });
            });

            const thinkingEvents = [];
            const tokenEvents = [];

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'deepseek-r1', message: 'Complex question' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: thinking')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) thinkingEvents.push(JSON.parse(match[1]).content);
                            }
                            if (part.includes('event: token')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) tokenEvents.push(JSON.parse(match[1]).content);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { thinkingEvents, tokenEvents });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(thinkingEvents).toEqual(['Analyzing...', ' the problem']);
                    expect(tokenEvents).toEqual(['Here is', ' the answer']);
                    done();
                });
        }, 10000);
    });

    describe('4. RAG Integration', () => {
        it('should include RAG sources in done event', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onToken, onComplete }) => {
                onToken('Based on the manual');
                onComplete({
                    response: 'Based on the manual',
                    conversationId: 'conv123',
                    ragUsed: true,
                    ragSources: [{
                        text: 'Document context',
                        score: 0.92,
                        title: 'Manual.pdf',
                        source: 'uploads/manual.pdf'
                    }]
                });
            });

            let doneEvent = null;

            request(app)
                .post('/api/chat/stream')
                .send({
                    model: 'llama2',
                    message: 'What does the manual say?',
                    useRag: true
                })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: done')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) doneEvent = JSON.parse(match[1]);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { doneEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(doneEvent.ragUsed).toBe(true);
                    expect(doneEvent.ragSources).toHaveLength(1);
                    expect(doneEvent.ragSources[0].title).toBe('Manual.pdf');
                    done();
                });
        }, 10000);
    });

    describe('5. Authentication', () => {
        it('should accept authenticated requests (optionalAuth middleware)', async () => {
            chatService.handleChatRequestStream = jest.fn(async ({ onComplete }) => {
                onComplete({ response: 'Authenticated response', conversationId: 'conv123' });
            });

            const response = await request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' });

            // With optionalAuth, requests should work
            expect(response.status).toBe(200);
        });

        it('should pass the default userId through when auth is stripped', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ userId, onComplete }) => {
                expect(userId).toBe('default');
                onComplete({ response: 'Unauthenticated response', conversationId: 'conv123' });
            });

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(chatService.handleChatRequestStream).toHaveBeenCalledWith(
                        expect.objectContaining({ userId: 'default' })
                    );
                    done();
                });
        }, 10000);
    });

    describe('6. Client Disconnect Handling', () => {
        it('does not cancel when the POST body finishes normally', async () => {
            let signalAfterBodyCompletion = null;
            chatService.handleChatRequestStream = jest.fn(async ({ abortSignal, onComplete }) => {
                await new Promise(resolve => setTimeout(resolve, 30));
                signalAfterBodyCompletion = abortSignal.aborted;
                onComplete({ response: 'Still streaming', conversationId: 'conv-body-complete' });
            });

            const response = await request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' });

            expect(response.status).toBe(200);
            expect(signalAfterBodyCompletion).toBe(false);
            expect(response.text).toContain('event: done');
        }, 10000);

        it('aborts the service when the downstream SSE response disconnects', async () => {
            let server;
            let clientRequest;
            let clientResponse;
            let capturedSignal;
            let markStarted;
            let markAborted;
            const serviceStarted = new Promise(resolve => { markStarted = resolve; });
            const serviceAborted = new Promise(resolve => { markAborted = resolve; });
            const within = (promise, label) => Promise.race([
                promise,
                new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 3000))
            ]);

            chatService.handleChatRequestStream = jest.fn(({ abortSignal }) => {
                capturedSignal = abortSignal;
                markStarted();
                return new Promise(resolve => {
                    abortSignal.addEventListener('abort', () => {
                        markAborted();
                        resolve();
                    }, { once: true });
                });
            });

            try {
                server = await new Promise((resolve, reject) => {
                    const listeningServer = app.listen(0, '127.0.0.1', () => resolve(listeningServer));
                    listeningServer.once('error', reject);
                });
                const body = JSON.stringify({ model: 'llama2', message: 'Test' });
                const responseStarted = new Promise((resolve, reject) => {
                    clientRequest = http.request({
                        hostname: '127.0.0.1',
                        port: server.address().port,
                        path: '/api/chat/stream',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(body)
                        }
                    }, (response) => {
                        clientResponse = response;
                        resolve();
                    });
                    clientRequest.once('error', (error) => {
                        if (!clientResponse) reject(error);
                    });
                    clientRequest.end(body);
                });

                await within(Promise.all([serviceStarted, responseStarted]), 'stream start');
                expect(capturedSignal.aborted).toBe(false);

                clientResponse.destroy();
                await within(serviceAborted, 'service abort');

                expect(capturedSignal.aborted).toBe(true);
            } finally {
                clientResponse?.destroy();
                clientRequest?.destroy();
                if (server) {
                    server.closeAllConnections?.();
                    await new Promise(resolve => server.close(resolve));
                }
            }
        }, 10000);
    });

    describe('7. Feedback Submission After Streaming', () => {
        it('should return messageId in done event for feedback', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onComplete }) => {
                onComplete({
                    response: 'Test response',
                    conversationId: 'conv123',
                    messageId: 'msg456'
                });
            });

            let doneEvent = null;

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Test' })
                .parse((res, callback) => {
                    let text = '';
                    res.on('data', (chunk) => {
                        text += chunk.toString();
                        const parts = text.split('\n\n');
                        text = parts.pop();
                        parts.forEach(part => {
                            if (part.includes('event: done')) {
                                const match = part.match(/data: ({.*})/);
                                if (match) doneEvent = JSON.parse(match[1]);
                            }
                        });
                    });
                    res.on('end', () => {
                        callback(null, { doneEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(doneEvent.messageId).toBe('msg456');
                    expect(doneEvent.conversationId).toBe('conv123');
                    done();
                });
        }, 10000);
    });

    describe('8. Stats and Performance', () => {
        it('should include stats in done event', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ onToken, onComplete }) => {
                onToken('Test');
                onComplete({
                    response: 'Test',
                    conversationId: 'conv123',
                    stats: {
                        total_duration: 5000000,
                        eval_count: 50,
                        prompt_eval_count: 100
                    }
                });
            });

            let doneEvent = null;
            const parser = createSSEParser({
                done: (data) => { doneEvent = data; }
            });

            request(app)
                .post('/api/chat/stream')
                .send({ model: 'llama2', message: 'Performance test' })
                .parse((res, callback) => {
                    res.on('data', (chunk) => {
                        parser.processEvents(chunk.toString());
                    });
                    res.on('end', () => {
                        parser.flush();
                        callback(null, { doneEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(doneEvent).not.toBeNull();
                    expect(doneEvent.stats).toMatchObject({
                        eval_count: 50,
                        prompt_eval_count: 100
                    });
                    done();
                });
        }, 10000);
    });

    describe('9. Auto-Routing with Streaming', () => {
        it('should support auto-routing in streaming mode', (done) => {
            chatService.handleChatRequestStream = jest.fn(async ({ autoRoute, onToken, onComplete }) => {
                expect(autoRoute).toBe(true);
                onToken('Routed response');
                onComplete({
                    response: 'Routed response',
                    model: 'gpt-4',
                    routing: { taskType: 'coding', routed: true }
                });
            });

            let doneEvent = null;
            const parser = createSSEParser({
                done: (data) => { doneEvent = data; }
            });

            request(app)
                .post('/api/chat/stream')
                .send({
                    message: 'Write Python code',
                    autoRoute: true
                })
                .parse((res, callback) => {
                    res.on('data', (chunk) => {
                        parser.processEvents(chunk.toString());
                    });
                    res.on('end', () => {
                        parser.flush();
                        callback(null, { doneEvent });
                    });
                })
                .end((err, res) => {
                    if (err) return done(err);
                    expect(doneEvent).not.toBeNull();
                    expect(doneEvent.routing).toMatchObject({
                        taskType: 'coding',
                        routed: true
                    });
                    done();
                });
        }, 10000);
    });
});
