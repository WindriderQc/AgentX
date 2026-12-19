'use strict';

const { TrustedRuntimeServiceError } = require('./trustedRuntimeError');

// The gateway speaks OpenAI. Native chat accepts the schema itself as format.
function chatFormat(request) {
  if (request.format !== undefined) return request.format;
  const response = request.response_format;
  if (response?.type !== 'json_schema') return undefined;
  const schema = response.json_schema?.schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !Object.keys(schema).length) {
    throw new TrustedRuntimeServiceError('A non-empty JSON schema object is required.', {
      code: 'INFERENCE_SCHEMA_INVALID', statusCode: 400
    });
  }
  return schema;
}

function buildLocalPayload(request, model, options, keepAlive) {
  const common = {
    model,
    stream: request.stream === true,
    ...(Object.keys(options).length > 0 && { options }),
    ...(keepAlive !== undefined && { keep_alive: keepAlive })
  };
  if (request.mode === 'embed') {
    return {
      model,
      input: request.input,
      ...(request.truncate !== undefined && { truncate: request.truncate }),
      ...(Object.keys(options).length > 0 && { options }),
      ...(keepAlive !== undefined && { keep_alive: keepAlive })
    };
  }
  if (request.mode === 'chat') {
    const format = chatFormat(request);
    return {
      ...common,
      messages: request.messages,
      ...(Array.isArray(request.tools) && { tools: request.tools }),
      ...(format !== undefined && { format }),
      ...(request.think !== undefined && { think: request.think })
    };
  }
  return {
    ...common,
    prompt: request.prompt,
    ...(request.system !== undefined && { system: request.system }),
    ...(request.format !== undefined && { format: request.format }),
    ...(request.think !== undefined && { think: request.think })
  };
}

module.exports = { buildLocalPayload };
