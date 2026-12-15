'use strict';

const { Schema } = require('mongoose');

// Embedded in the canonical Conversation collection; no independent store.
module.exports = new Schema({
    traceId: { type: String, required: true },
    sessionId: { type: String, required: true },
    packId: { type: String, required: true },
    modeId: String,
    scopeId: { type: String },
    channel: { type: String, enum: ['text', 'voice'], default: 'text' },
    speechLanguage: { type: String, enum: ['fr', 'en'], default: undefined },
    textRetention: { type: String, enum: ['full', 'preview-only'], default: 'full' },
    clientTurnId: String,
    origin: { type: String, default: 'human' },
    outcome: { type: String, default: 'not_recorded' },
    applicationEvent: { type: Object, default: null },
    // LLMx keeps the bounded proposal and its browser receipt on the same turn.
    sceneProposal: { type: Object, default: null },
    sceneReceipt: { type: Object, default: null },
    // Core's bounded Family math picture, separate from browser evidence.
    familyMathPicture: { type: Object, default: undefined },
    sceneProposedReplyText: { type: String, default: '' },
    // Blocks shown on screen, never spoken (#167). Secrets are stored redacted.
    display: { type: [Object], default: undefined },
    // Ordered safe answer on this canonical turn; speech references its revision.
    written: { type: Object, default: undefined },
    speechProjection: { type: Object, default: undefined },
    // Slider positions the person left on this turn's math cards, by block id (#1270).
    mathValues: { type: Object, default: undefined },
    interrupted: { type: Boolean, default: false },
    interruptionState: { type: String, enum: ['', 'confirmed', 'failed'], default: '' },
    // A spoken turn's browser timeline: ms from the end of the person's speech.
    voiceTimings: { type: Object, default: undefined },
    // The waiting reaction decided for a Family voice turn: its numbers and fixed phrase, never the words heard.
    waitingReaction: { type: Object, default: undefined },
    // Where the turn's server time went (prepared, executed, native run steps), in ms.
    serverTimings: { type: Object, default: undefined },
    // Source/response qualification for the existing timelines; not acoustic evidence.
    phaseEvidence: { type: Object, default: undefined },
    // Exact advisory references placed in this turn's selected context, not proof of influence.
    adviceRefs: { type: [Object], default: undefined },
    // Selected presentation and its bounded Core read on this turn, historical
    // evidence after the turn. Browser display and native data stay distinct.
    presentationContext: { type: Object, default: undefined },
    inputPreview: String,
    replyPreview: String,
    inputSha256: String,
    replySha256: String,
    safetyFlags: { type: [String], default: [] },
    parentAttention: { type: Boolean, default: false },
    // Set when the reply is a fixed safety sentence chosen by a rule, not written by a model.
    safetyReply: { type: String, enum: ['escalation', 'child_boundary'], default: undefined },
    // Which catalog clip the surface was told to play, so the parent journal
    // shows what the child actually heard, not only what was said.
    soundId: { type: String, default: '' },
    model: String,
    hostKey: String,
    routingSource: String,
    routeTier: { type: String, enum: ['deterministic', 'router', 'primary', 'backup', 'agent'], default: 'deterministic' },
    fallbackUsed: { type: Boolean, default: false },
    fallbackReason: { type: String, default: '' },
    knowledgeStatus: String,
    knowledgeSourceCount: { type: Number, default: 0 },
    // Supplied context or a knowledge tool receipt (rag_search, memory_search,
    // wiki_search) on this turn. Unset on turns recorded before it existed.
    knowledgeUsed: { type: Boolean, default: undefined },
    knowledgeCorpusFingerprint: String,
    personalContinuity: { type: Object, default: null },
    toolEvidence: { type: Object, default: null },
    // The team member who answered when the turn addressed one directly (#41).
    speakerAgentId: { type: String, default: '' },
    speaker: { type: new Schema({
      agentId: String, personaId: { type: String, default: null },
      personaVersion: { type: Number, default: null }, name: String
    }, { _id: false }), default: undefined },
    performedBy: { type: [new Schema({
      agentId: String, runId: { type: String, default: null }
    }, { _id: false })], default: undefined },
    // Requested synthesis, not proof of playback or of a client fallback.
    voice: { type: new Schema({ provider: String, voice: String }, { _id: false }), default: undefined },
    durationMs: Number,
    source: { type: String, default: 'household-persona' },
    sourceTurnId: { type: String, default: '' },
    sequence: { type: Number, default: 0 },
    persona: { type: String, default: '' },
    memoryState: {
      type: String,
      enum: ['not_applicable', 'captured', 'processing', 'processed', 'failed'],
      default: 'not_applicable',
      index: true
    },
    memoryAttempts: { type: Number, default: 0 },
    memoryNextAttemptAt: { type: Date, default: null },
    memoryExplicit: { type: Boolean, default: false },
    sourceCompletedAt: { type: Date, default: null },
    memoryClaimedAt: { type: Date, default: null },
    memoryProcessedAt: { type: Date, default: null },
    memoryError: { type: String, default: '' },
    memoryIds: { type: [String], default: [] }
  }, { _id: false, timestamps: true, minimize: false });
