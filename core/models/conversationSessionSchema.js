'use strict';

const { Schema } = require('mongoose');

// Embedded in the canonical Conversation collection; no independent store.
module.exports = new Schema({
    sessionId: { type: String, required: true },
    packId: { type: String, required: true },
    modeId: { type: String, required: true },
    scopeId: { type: String, required: true },
    label: { type: String, default: '' },
    persona: { type: Object, default: null },
    inference: { type: Object, default: null },
    voice: { type: Object, default: null },
    visual: { type: Object, default: null },
    agentId: { type: String, default: 'main' },
    backend: { type: String, enum: ['openclaw', 'agentx', 'hermes', 'opencode'], default: null },
    // Retained contexts store the explicit OFF choice. Ephemeral contexts live
    // only in the volatile service and never reach this schema.
    ephemeral: { type: Boolean, default: false },
    ephemeralExplicit: { type: Boolean, default: false },
    // Native Hermes dispatch identity and terminal receipt; unresolved work fences new turns.
    hermesRuntime: { type: Object, default: undefined },
    openCodeModel: { type: String, default: undefined },
    openCodeRuntime: { type: Object, default: undefined },
    // Core-owned asynchronous collaborator request, dispatch fence and native identity.
    consultation: { type: Object, default: undefined },
    // Consent requests contain metadata only. Captures use canonical attachments.
    screenCaptures: { type: [new Schema({
      requestId: { type: String, required: true }, purpose: { type: String, required: true, maxlength: 300 },
      status: { type: String, enum: ['awaiting_consent', 'attached', 'declined'], required: true },
      createdAt: { type: Date, required: true }, expiresAt: { type: Date, required: true },
      attachment: { type: require('./attachmentReferenceSchema'), default: undefined }
    }, { _id: false })], default: undefined },
    agentSessionKey: { type: String, default: null },
    // Native session keys of the team members addressed directly in this conversation (#41).
    agentSessionKeys: { type: Object, default: undefined },
    // The last direct exchange with a member, given once to the conversation's agent.
    teamExchange: { type: Object, default: undefined },
    familyTidy: { type: Object, default: undefined },
    // Durable Atelier native-analysis dispatch fence; unknown work requires native-owner reconciliation.
    illustrationRetention: { type: Object, default: undefined },
    imageInspection: { type: Object, default: undefined },
    llmx: { type: Object, default: null },
    // Household background reviewer: the latest bounded result and latest refusal, each
    // replaced by the next one and erased with the conversation. Advisory, never transcript.
    backgroundReview: { type: Object, default: undefined },
    // Historical Household proposal evidence. Retained on import/export only;
    // the current runtime does not execute or resume this retired action field.
    toolAction: { type: Object, default: undefined },
    status: { type: String, enum: ['active', 'closed'], default: 'active' },
    // Content-free identity retained to reject replay/import after forgetting.
    deletedAt: { type: Date, default: undefined },
    deleteCleanupPending: { type: Boolean, default: undefined },
    turnCount: { type: Number, default: 0 },
    lastTurnAt: { type: Date, default: null }
  }, { _id: false, timestamps: true, minimize: false });
