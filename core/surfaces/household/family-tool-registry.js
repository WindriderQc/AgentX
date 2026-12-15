'use strict';
// Select shared family reads and scoped display handlers, never an owner catalogue.
const bus = require('../../src/services/mcpSkillBus');
const web = require('../../src/services/mcpOwnerTools');
const network = require('./secretary-mcp');
const Ajv = require('ajv');
const sources = require('./family-source-tools');
const cards = require('./family-card-tool');
const inbox = require('./family-inbox-tool');
const timer = require('./family-timer-tool');
const tidy = require('./family-tidy-tool');
const plant = require('./family-plant-tool');
const TOOLS = [...sources.TOOLS, cards.TOOL, inbox.TOOL, timer.TOOL, tidy.TOOL, plant.TOOL, ...bus.TOOLS.filter(t => ['iss_passes', 'artx_read', 'artx_present'].includes(t.name)),
  ...web.TOOLS.filter(t => t.name === 'web_search'),
  ...network.SECRETARY_TOOLS.filter(t => ['network_devices', 'get_sound'].includes(t.name))];
const ajv = new Ajv({ strict: false, validateFormats: false });
const validators = new Map(TOOLS.map(t => [t.name, ajv.compile(t.inputSchema)]));
async function callTool(params, deps, tools) {
  if (!validators.get(params.name)?.(params.arguments || {})) return { isError: true,
    structuredContent: { error: 'INVALID_ARGUMENTS', message: 'Unknown family read or invalid arguments.' } };
  if (sources.TOOLS.some(tool => tool.name === params.name)) return sources.callTool(params, deps);
  if (params.name === timer.TOOL.name) return timer.callTool(params.arguments, deps?.kitchenTimer);
  if (params.name === tidy.TOOL.name) return tidy.callTool(params.arguments, deps?.tidy);
  if (params.name === plant.TOOL.name) return plant.callTool(params.arguments, deps?.plants);
  if (params.name === inbox.TOOL.name) return inbox.callTool(params.arguments, deps?.familyInbox);
  if (params.name === cards.TOOL.name) return cards.callTool(params.arguments, deps?.familyCards);
  if (params.name === 'web_search') {
    const reply = await web.handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, deps);
    return reply.result;
  }
  if (['network_devices', 'get_sound'].includes(params.name)) return network.callSecretaryTool(params.name, params.arguments, deps);
  return bus.callTool(params, deps, tools);
}
module.exports = { TOOLS, callTool };
