'use strict';

const { VOICE_PRESENTATION_INSTRUCTION, readingRequested } = require('../voice/presentation');
const { createReplyChannels } = require('../voice/replyChannels');
const { blockText } = require('../../../public/js/conversation-written');

// A spoken Playground turn retains the same persona, sources and execution
// owner as typed chat. Only the inference envelope gets this presentation hint.
function voicePrompt(prompt, features) {
  if (!features?.playgroundVoice || features.omitPlaygroundPersona) return prompt;
  return [prompt, VOICE_PRESENTATION_INSTRUCTION].filter(Boolean).join('\n\n');
}

// Retain Markdown structure in the transcript, even if code contains a fence.
function markdownBlock(block) {
  if (block.kind !== 'code' && block.kind !== 'table') return blockText(block);
  let body = block.body;
  if (block.kind === 'code') {
    const fence = '`'.repeat((body.match(/`+/g) || []).reduce((size, run) => Math.max(size, run.length + 1), 3));
    body = [fence, body, fence].join('\n');
  }
  return '\n\n' + [block.title, body].filter(Boolean).join('\n\n') + '\n\n';
}

// Chat persists Markdown. Flatten only the ordered, public written events,
// including the screen details. Speech never falls back to this transcript.
function createPlaygroundVoice({ conversationFeatures, message, onToken, onSpeech, abortSignal }) {
  const language = conversationFeatures?.playgroundVoice;
  if (!language) return null;
  let written = '', pendingSpeech = false;
  const flush = () => {
    if (pendingSpeech && !abortSignal?.aborted) onSpeech?.({ end: true });
    pendingSpeech = false;
  };
  const channels = createReplyChannels({
    language, readAloud: readingRequested(message),
    onSay(content) {
      pendingSpeech = true;
      if (!abortSignal?.aborted) onSpeech?.({ content });
    },
    onShowStart: flush,
    onWritten({ segment, block }) {
      const text = segment.kind === 'text' ? segment.text : markdownBlock(block);
      written += text;
      if (text && !abortSignal?.aborted) onToken?.(text);
    }
  });
  return {
    push: channels.push,
    end(content) {
      if (!channels.received) channels.push(content);
      const { say } = channels.end({ completed: true });
      flush();
      return { response: written.trim(), speech: say };
    }
  };
}

module.exports = { voicePrompt, createPlaygroundVoice };
