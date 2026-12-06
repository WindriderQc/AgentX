'use strict';

jest.mock('../../../models/ModelPerformanceProfile', () => ({ find: jest.fn() }));

const ModelPerformanceProfile = require('../../../models/ModelPerformanceProfile');
const { voiceByEntry, voiceKey } = require('../../../src/services/benchmark/leaderboardVoice');
const { loadLeaderboardTextModules } = require('../../helpers/browserModule');

const text = loadLeaderboardTextModules();
const fluent = {
    status: 'fluent', fluentPromptTokens: 16384, warmTtftMs: 420, coldTtftMs: 9100, decodeTokensPerSec: 48,
    thresholds: { warmTtftMs: 1000, decodeTokensPerSec: 15 },
    sizes: [{ promptTokens: 16384, status: 'pass', warmTtftMs: 420, coldTtftMs: 9100, decodeTokensPerSec: 48, cacheHit: true }]
};

describe('voice badge', () => {
    test('names the largest fluent prompt and the warm first word', () => {
        const chip = text.voiceChip({ voice: fluent });
        expect(chip).toContain('≤ 16k prompt');
        expect(chip).toContain('420 ms');
        expect(chip).toContain('9.1 s cold');
        expect(text.voiceTimingItem({ voice: fluent })).toContain('≤ 16k · 420 ms');
    });

    test('says too slow, and stays empty without a measurement', () => {
        expect(text.voiceChip({ voice: { ...fluent, status: 'too_slow', fluentPromptTokens: null } })).toContain('too slow for voice');
        expect(text.voiceChip({ voice: null })).toBe('');
        expect(text.voiceChip({ voice: { status: 'not_measured' } })).toBe('');
        expect(text.voiceTimingItem({})).toBe('');
    });
});

describe('leaderboard voice join', () => {
    test('keys the newest current profile by model and host URL, ignoring :latest and a trailing slash', async () => {
        ModelPerformanceProfile.find.mockReturnValue({
            sort: () => ({
                lean: async () => [
                    { modelName: 'qwen:latest', artifact: { hostUrl: 'http://gpu-a.lan:11434/' }, profile: { voiceProbe: { summary: fluent, sizes: [{ targetPromptTokens: 16384, status: 'pass', warmTtftMs: 420 }] } } },
                    { modelName: 'qwen', artifact: { hostUrl: 'http://gpu-a.lan:11434' }, profile: { voiceProbe: { summary: { status: 'too_slow' } } } }
                ]
            })
        });
        const byEntry = await voiceByEntry();
        const voice = byEntry.get(voiceKey('qwen', 'http://GPU-A.lan:11434'));
        expect(voice.status).toBe('fluent');
        expect(voice.sizes[0]).toMatchObject({ promptTokens: 16384, warmTtftMs: 420 });
        expect(ModelPerformanceProfile.find.mock.calls[0][0]).toMatchObject({ active: true, stale: { $ne: true } });
    });
});
