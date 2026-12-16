'use strict';
// Compare a graph generated here with the worker's pinned /object_info.
// The supervisor replaces the three file lists from the filesystem. The
// component verifier checks those separately. LoadImage names are synthetic.
const live = new Set(['UNETLoader.unet_name', 'VAELoader.vae_name', 'CLIPLoader.clip_name', 'LoadImage.image']);
const record = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);

function graphIssues(graph, nodes) {
  const problems = new Set();
  const fail = (address, reason) => problems.add(address + ': ' + reason);
  for (const { class_type: name, inputs } of Object.values(graph)) {
    const node = nodes[name];
    if (!record(node?.input?.required)) {
      fail(name, 'node schema missing');
      continue;
    }
    if (name === 'SaveImage' && node.output_node !== true) fail(name, 'not an output node');
    const known = new Set();
    function validate(key, spec, required) {
      const address = name + '.' + key;
      known.add(key);
      if (!Array.isArray(spec)) return fail(address, 'invalid input schema');
      const [type, options = {}] = spec;
      if (!record(options)) return fail(address, 'invalid input schema');
      const value = inputs[key];
      if (type === 'COMFY_AUTOGROW_V3') {
        const template = options.template;
        const ports = Object.values({ ...template?.input?.required, ...template?.input?.optional });
        if (ports.length !== 1 || !(Array.isArray(template.names) || (typeof template.prefix === 'string' && template.prefix))) {
          return fail(address, 'unsupported list schema');
        }
        const list = Object.keys(inputs).filter(k => k.startsWith(key + '.'));
        if ((required || list.length) && list.length < (template.min ?? 1)) fail(address, 'missing list items');
        if (list.length > (template.max ?? template.names?.length ?? Infinity)) fail(address, 'too many list items');
        list.forEach((field, index) => {
          const expected = template.names?.[index] ?? (template.prefix && template.prefix + index);
          if (field !== key + '.' + expected) fail(address, 'unexpected list input or order');
          validate(field, ports[0], true);
        });
        return;
      }
      if (value === undefined) {
        if (required) fail(address, 'missing required input');
        return;
      }
      if (type === 'COMFY_DYNAMICCOMBO_V3') {
        const option = Array.isArray(options.options) && options.options.find(choice => choice?.key === value);
        if (!record(option?.inputs)) return fail(address, 'unsupported variant');
        return fields(option.inputs, key + '.');
      }
      if (Array.isArray(value)) {
        const [source, index] = value;
        if (value.length !== 2 || typeof source !== 'string' || !Number.isSafeInteger(index) || index < 0 || !Object.hasOwn(graph, source)) {
          return fail(address, 'invalid link');
        }
        const producer = nodes[graph[source].class_type];
        // A missing node is reported once. Its downstream types are unknown.
        if (producer && (!Array.isArray(producer.output) || producer.output[index] !== type)) fail(address, 'incompatible output');
        return;
      }
      const choices = Array.isArray(type) ? type : options.options;
      if (live.has(address)) {
        if ((!Array.isArray(type) && type !== 'COMBO') || typeof value !== 'string' || !value) fail(address, 'invalid file input');
      } else if (Array.isArray(choices)) {
        if (!choices.includes(value)) fail(address, 'unsupported option');
      } else if (type === 'INT' || type === 'FLOAT') {
        if (!Number.isFinite(value) || (type === 'INT' && !Number.isSafeInteger(value)) || value < options.min || value > options.max) {
          fail(address, 'invalid numeric value');
        }
      } else if (!(type === 'STRING' && typeof value === 'string') && !(type === 'BOOLEAN' && typeof value === 'boolean')) {
        fail(address, 'incompatible value');
      }
    }
    function fields(schema, prefix = '') {
      for (const [key, spec] of Object.entries(schema?.required || {})) validate(prefix + key, spec, true);
      for (const [key, spec] of Object.entries(schema?.optional || {})) validate(prefix + key, spec, false);
    }
    fields(node.input);
    for (const key of Object.keys(inputs)) if (!known.has(key)) fail(name + '.' + key, 'input absent from schema');
  }
  return [...problems].sort();
}
module.exports = { graphIssues };
