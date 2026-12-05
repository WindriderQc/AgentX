'use strict';

const Receipt = require('../../../models/ProfilerQueueReceipt');

function projectQueue(tracker) {
  const { status: queueStatus, launchConfirmed, queueRequestId = null, hostId, hostName, depth,
    cancelled, currentIndex, total, models, skippedRecent, startedAt, finishedAt, summary, error } = tracker;
  return { queueStatus, launchConfirmed, queueRequestId, hostId, hostName, depth,
    cancelled, currentIndex, total, models, skippedRecent, startedAt, finishedAt, summary, error };
}

async function createQueueReceipt(tracker) {
  await Receipt.create({ _id: tracker.queueId, hostId: tracker.hostId,
    ...(tracker.queueRequestId && { queueRequestId: tracker.queueRequestId }), progress: projectQueue(tracker) });
}

function saveQueueReceipt(tracker) {
  return Receipt.updateOne({ _id: tracker.queueId }, { $set: { progress: projectQueue(tracker) } });
}

async function findQueueReceipt(queueRequestId) {
  if (!queueRequestId) return null;
  const row = await Receipt.findOne({ queueRequestId }).select('_id queueRequestId hostId').lean();
  return row && { queueId: row._id, queueRequestId: row.queueRequestId, hostId: row.hostId };
}

async function readQueueProgress(queueId) {
  const row = await Receipt.findById(queueId).lean();
  if (!row) return null;
  const progress = row.progress;
  if (progress.queueStatus !== 'running') return progress;
  return { ...progress, queueStatus: 'interrupted',
    error: 'Live progress was lost. Inspect the saved stages and runtime recovery before resuming.' };
}

module.exports = { projectQueue, createQueueReceipt, saveQueueReceipt, findQueueReceipt, readQueueProgress };
