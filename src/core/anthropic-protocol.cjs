'use strict';

const crypto = require('node:crypto');
const { nativeResponse, activeThinkingLevels } = require('./protocol.cjs');
const { OPENCODE_USER_AGENT } = require('./config.cjs');

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const MAX_STREAM_VALUE = 8 * 1024 * 1024;

function protocolError(code, message) {
  return Object.assign(new Error(message), { code });
}

function anthropicHeaders(model, body) {
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    accept: 'application/json, text/event-stream',
  };
  for (const [name, value] of Object.entries(model?.headers || {})) {
    const key = name.toLowerCase();
    if (['user-agent', 'content-type', 'accept', 'content-length'].includes(key)) continue;
    headers[key] = value;
  }
  if (!headers['x-api-key'] && model?.apiKey) headers['x-api-key'] = model.apiKey;
  if (model?.spoofOpenCode === true) headers['user-agent'] = OPENCODE_USER_AGENT;
  if (body) headers['content-length'] = String(body.length);
  return headers;
}

function resolveMaxTokens(chat, model) {
  for (const candidate of [chat.max_tokens, chat.max_completion_tokens, model?.maxOutputTokens]) {
    const number = Number(candidate);
    if (Number.isSafeInteger(number) && number > 0) return number;
  }
  return DEFAULT_MAX_TOKENS;
}

function normalizeAnthropicSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const clone = structuredClone(schema);
  if (!clone.type) clone.type = 'object';
  if (clone.type === 'object' && (!clone.properties || typeof clone.properties !== 'object')) {
    clone.properties = {};
  }
  return clone;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string' && block.text) parts.push(block.text);
  }
  return parts.join('\n');
}

function imageBlock(block) {
  const image = block.image_url;
  const url = typeof image === 'string' ? image : image?.url;
  if (typeof url !== 'string' || !url.trim()) {
    throw protocolError('EATTACHMENTFORMAT', 'Image content is missing a valid source.');
  }
  const dataUri = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
  if (dataUri) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: dataUri[1],
        data: dataUri[2].replace(/\s+/g, ''),
      },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: 'image', source: { type: 'url', url } };
  }
  throw protocolError('EATTACHMENTFORMAT', 'Unsupported image content URL format.');
}

function toAnthropicBlocks(content, role) {
  if (content === null || content === undefined) return [];
  if (typeof content === 'string') {
    if (!content) return [];
    if (role === 'assistant' && !content.trim()) return [];
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) blocks.push({ type: 'text', text: block });
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' || block.type === 'image' || block.type === 'tool_use' || block.type === 'tool_result') {
      if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text) blocks.push({ type: 'text', text: block.text });
      } else {
        blocks.push(structuredClone(block));
      }
      continue;
    }
    if (block.type === 'image_url' || block.image_url) {
      blocks.push(imageBlock(block));
      continue;
    }
    if (typeof block.text === 'string' && block.text) blocks.push({ type: 'text', text: block.text });
  }
  return blocks;
}

function parseToolArguments(value) {
  if (value === undefined || value === null || value === '') return {};
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool arguments must be valid JSON.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool arguments must be a JSON object.');
  }
  return parsed;
}

function toAnthropicRequest(chat, model = {}) {
  if (!chat || typeof chat !== 'object' || Array.isArray(chat)) {
    throw protocolError('EPROVIDERFORMAT', 'Chat request payload is invalid.');
  }
  const systemParts = [];
  const messages = [];
  const pushBlocks = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last && last.role === role) {
      if (role === 'user') {
        // Anthropic requires tool_result blocks at the start of a user turn,
        // before any text or image attachments.
        const existingResults = last.content.filter(block => block.type === 'tool_result');
        const existingOther = last.content.filter(block => block.type !== 'tool_result');
        const incomingResults = blocks.filter(block => block.type === 'tool_result');
        const incomingOther = blocks.filter(block => block.type !== 'tool_result');
        last.content = [...existingResults, ...incomingResults, ...existingOther, ...incomingOther];
      } else {
        last.content.push(...blocks);
      }
      return;
    }
    if (role === 'user') {
      const results = blocks.filter(block => block.type === 'tool_result');
      const other = blocks.filter(block => block.type !== 'tool_result');
      messages.push({ role, content: [...results, ...other] });
      return;
    }
    messages.push({ role, content: [...blocks] });
  };

  const pendingToolUses = new Set();
  for (const message of chat.messages || []) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') {
      const text = contentToText(message.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (message.role === 'tool') {
      if (!pendingToolUses.has(message.tool_call_id)) {
        throw protocolError('ETOOLHISTORY', 'Tool result does not match a preceding tool call. Start a new conversation after switching providers.');
      }
      pendingToolUses.delete(message.tool_call_id);
      let toolContent;
      if (typeof message.content === 'string') {
        toolContent = message.content;
      } else if (Array.isArray(message.content)) {
        const converted = toAnthropicBlocks(message.content, 'user')
          .filter(block => block.type === 'text' || block.type === 'image');
        toolContent = converted.length ? converted : JSON.stringify(message.content);
      } else {
        toolContent = message.content === undefined || message.content === null ? '' : JSON.stringify(message.content);
      }
      pushBlocks('user', [{
        type: 'tool_result',
        tool_use_id: message.tool_call_id,
        content: toolContent,
      }]);
      continue;
    }
    if (message.role === 'assistant') {
      if (pendingToolUses.size > 0) {
        throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
      }
      const blocks = toAnthropicBlocks(message.content, 'assistant');
      for (const call of message.tool_calls || []) {
        const fn = call?.function || call || {};
        if (typeof call?.id !== 'string' || !call.id.trim()) {
          throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool call is missing an ID.');
        }
        if (typeof fn.name !== 'string' || !fn.name.trim()) {
          throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool call is missing a name.');
        }
        if (pendingToolUses.has(call.id)) {
          throw protocolError('ETOOLHISTORY', 'Duplicate tool call ID in conversation history.');
        }
        pendingToolUses.add(call.id);
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: fn.name,
          input: parseToolArguments(fn.arguments),
        });
      }
      pushBlocks('assistant', blocks);
      continue;
    }
    if (message.role === 'user') {
      const userBlocks = toAnthropicBlocks(message.content, 'user');
      const results = userBlocks.filter(block => block.type === 'tool_result');
      if (results.length) {
        for (const block of results) {
          if (!pendingToolUses.has(block.tool_use_id)) {
            throw protocolError('ETOOLHISTORY', 'Tool result does not match a preceding tool call. Start a new conversation after switching providers.');
          }
          pendingToolUses.delete(block.tool_use_id);
        }
      } else if (pendingToolUses.size > 0) {
        const lastAssistant = messages.at(-1)?.role === 'assistant';
        if (lastAssistant) {
          throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
        }
      }
      pushBlocks('user', userBlocks);
    }
  }
  if (pendingToolUses.size > 0) {
    throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
  }

  const request = {
    model: chat.model || model.model,
    max_tokens: resolveMaxTokens(chat, model),
    messages,
    stream: Boolean(chat.stream),
  };
  if (systemParts.length) request.system = systemParts.join('\n\n');
  const thinkingEffort = chat.reasoning_effort;
  if (thinkingEffort && thinkingEffort !== 'none') {
    if (activeThinkingLevels(model).length >= 2 || model.supportsThinking === true) request.thinking = { type: 'adaptive' };
    request.output_config = { effort: thinkingEffort === 'xhigh' || thinkingEffort === 'max' ? 'max' : thinkingEffort === 'minimal' ? 'low' : thinkingEffort };
  }
  if (Array.isArray(chat.tools) && chat.tools.length) {
    request.tools = chat.tools.map(tool => {
      const fn = tool?.function || tool || {};
      return {
        name: fn.name,
        description: fn.description || '',
        input_schema: normalizeAnthropicSchema(fn.parameters),
      };
    });
  }
  if (request.tools && chat.tool_choice) {
    if (chat.tool_choice === 'none') request.tool_choice = { type: 'none' };
    else if (chat.tool_choice === 'required') request.tool_choice = { type: 'any' };
    else if (chat.tool_choice === 'auto') request.tool_choice = { type: 'auto' };
    else if (typeof chat.tool_choice === 'object') {
      const name = chat.tool_choice.name || chat.tool_choice.function?.name;
      if (name) request.tool_choice = { type: 'tool', name };
    }
  }
  if (chat.temperature !== undefined && chat.temperature !== null && Number.isFinite(chat.temperature)) {
    request.temperature = chat.temperature;
  }
  if (chat.top_p !== undefined && chat.top_p !== null && Number.isFinite(chat.top_p)) {
    request.top_p = chat.top_p;
  }
  return request;
}

function mapStopReason(stopReason) {
  if (stopReason === 'max_tokens') return 'MAX_TOKENS';
  if (stopReason === 'refusal') return 'SAFETY';
  return 'STOP';
}

function assertVisibleOutput(parts) {
  const visible = parts.some(part => part.functionCall || (!part.thought && typeof part.text === 'string' && part.text.trim()));
  if (!visible) {
    throw protocolError('EEMPTYPROVIDEROUTPUT', 'Provider returned no visible text or tool calls (empty or reasoning-only response).');
  }
}

function normalizeToolInput(input) {
  if (input === undefined || input === null || input === '') return {};
  let parsed = input;
  if (typeof input === 'string') {
    try { parsed = JSON.parse(input); }
    catch { throw protocolError('EINVALIDTOOLARGUMENTS', 'Provider returned invalid JSON tool arguments.'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool arguments must be a JSON object.');
  }
  return parsed;
}

function mapToolUse(block, names, callIds) {
  if (typeof block.name !== 'string' || !block.name.trim() || block.name.length > 256) {
    throw protocolError('EPROVIDERFORMAT', 'Provider returned a tool call with an invalid name.');
  }
  const name = names.get(block.name);
  if (!name) throw protocolError('EUNDECLAREDPROVIDERTOOL', 'Provider returned a tool that was not declared in this request.');
  const id = typeof block.id === 'string' && block.id.trim()
    ? block.id
    : `toolu_${crypto.randomBytes(12).toString('hex')}`;
  if (id.length > 512) throw protocolError('EPROVIDERFORMAT', 'Provider returned an oversized tool call ID.');
  if (callIds && callIds.has(id)) throw protocolError('EDUPLICATETOOLCALL', 'Provider returned duplicate function call IDs.');
  if (callIds) callIds.add(id);
  return {
    functionCall: {
      name,
      args: normalizeToolInput(block.input),
      id,
    },
  };
}

function fromAnthropicResponse(data, names) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw protocolError('EPROVIDERFORMAT', 'Provider did not return an Anthropic Messages response.');
  }
  if (data.type === 'error' || data.error) {
    const error = protocolError('EPROVIDERFAILED', 'Anthropic reported a failed response.');
    const status = Number.isInteger(data.error?.status) ? data.error.status : Number.isInteger(data.status) ? data.status : undefined;
    if (status) { error.status = status; error.statusCode = status; }
    throw error;
  }
  if (!Array.isArray(data.content)) {
    throw protocolError('EPROVIDERFORMAT', 'Provider did not return an Anthropic Messages response.');
  }
  const parts = [];
  const callIds = new Set();
  const stopReason = typeof data.stop_reason === 'string' ? data.stop_reason : 'end_turn';
  for (const block of data.content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw protocolError('EPROVIDERFORMAT', 'Provider returned an invalid content block.');
    }
    if (block.type === 'thinking') {
      if (typeof block.thinking === 'string' && block.thinking) parts.push({ text: block.thinking, thought: true });
      continue;
    }
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push({ text: block.text });
      continue;
    }
    if (block.type === 'tool_use') {
      if (stopReason === 'max_tokens' || stopReason === 'refusal') {
        throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
      }
      parts.push(mapToolUse(block, names, callIds));
    }
  }
  const finishReason = mapStopReason(stopReason);
  if (finishReason !== 'SAFETY') assertVisibleOutput(parts);
  return nativeResponse(parts, finishReason, data.usage);
}

class AnthropicStreamTranslator {
  constructor(names) {
    this.names = names;
    this.blocks = new Map();
    this.toolCalls = new Map();
    this.callIds = new Set();
    this.started = false;
    this.finished = false;
    this.sawVisible = false;
    this.stopReason = null;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.usageSeen = false;
  }

  emitText(outputs, text, thought = false) {
    if (typeof text !== 'string' || !text) return;
    if (!thought && text.trim()) this.sawVisible = true;
    outputs.push(nativeResponse([{ text, ...(thought ? { thought: true } : {}) }]));
  }

  finalizeToolBlock(index, block) {
    if (this.toolCalls.has(index)) return;
    let input;
    const raw = block.json.trim();
    if (raw) {
      try { input = JSON.parse(raw); }
      catch { throw protocolError('EINVALIDTOOLARGUMENTS', 'Provider returned invalid JSON tool arguments.'); }
    } else {
      input = block.initialInput || {};
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool arguments must be a JSON object.');
    }
    this.toolCalls.set(index, mapToolUse({ id: block.id, name: block.name, input }, this.names, this.callIds));
  }

  accept(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw protocolError('EPROVIDERFORMAT', 'Provider stream returned an invalid event.');
    }
    const type = data.type;
    if (typeof type !== 'string' || type.startsWith('response.') || Array.isArray(data.choices)) {
      throw protocolError('EPROVIDERFORMAT', 'Provider stream did not match the selected API format.');
    }
    if (this.finished) return [];
    if (type === 'ping') return [];
    if (type === 'error') {
      const error = protocolError('EPROVIDERFAILED', 'Anthropic stream reported an error.');
      const status = Number.isInteger(data.error?.status) ? data.error.status : Number.isInteger(data.status) ? data.status : undefined;
      if (status) { error.status = status; error.statusCode = status; }
      throw error;
    }
    if (type === 'message_start') {
      if (this.started) throw protocolError('EPROVIDERFORMAT', 'Duplicate message_start event.');
      if (!data.message || typeof data.message !== 'object' || Array.isArray(data.message)) {
        throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid message_start event.');
      }
      this.started = true;
      const usage = data.message.usage;
      if (usage && typeof usage === 'object') {
        if (Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0) { this.inputTokens = usage.input_tokens; this.usageSeen = true; }
        if (Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0) { this.outputTokens = usage.output_tokens; this.usageSeen = true; }
      }
      if (typeof data.message.stop_reason === 'string' && data.message.stop_reason) this.stopReason = data.message.stop_reason;
      return [];
    }
    if (!this.started) {
      throw protocolError('EPROVIDERFORMAT', 'Anthropic stream did not start with message_start.');
    }
    if (type === 'content_block_start') {
      const index = data.index;
      if (!Number.isSafeInteger(index) || index < 0 || index >= 4096) {
        throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid content block index.');
      }
      const block = data.content_block;
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid content block.');
      }
      const outputs = [];
      if (block.type === 'text') {
        this.blocks.set(index, { type: 'text', stopped: false });
        if (typeof block.text === 'string' && block.text) this.emitText(outputs, block.text);
        return outputs;
      }
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        this.blocks.set(index, { type: 'thinking', stopped: false });
        if (typeof block.thinking === 'string' && block.thinking) this.emitText(outputs, block.thinking, true);
        return outputs;
      }
      if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || !block.id.trim() || block.id.length > 512) {
          throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned a tool call with an invalid ID.');
        }
        if (typeof block.name !== 'string' || !block.name.trim() || block.name.length > 256) {
          throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned a tool call with an invalid name.');
        }
        const initialInput = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input : {};
        this.blocks.set(index, { type: 'tool_use', id: block.id, name: block.name, initialInput, json: '', stopped: false });
        return outputs;
      }
      this.blocks.set(index, { type: typeof block.type === 'string' ? block.type : 'unknown', stopped: false });
      return outputs;
    }
    if (type === 'content_block_delta') {
      const block = this.blocks.get(data.index);
      if (!block) throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned a delta for an unknown content block.');
      const delta = data.delta;
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
        throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid content delta.');
      }
      const outputs = [];
      if (delta.type === 'text_delta') {
        if (block.type !== 'text' || typeof delta.text !== 'string') {
          throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid text delta.');
        }
        this.emitText(outputs, delta.text);
        return outputs;
      }
      if (delta.type === 'thinking_delta') {
        if (block.type !== 'thinking' || typeof delta.thinking !== 'string') {
          throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid thinking delta.');
        }
        this.emitText(outputs, delta.thinking, true);
        return outputs;
      }
      if (delta.type === 'input_json_delta') {
        if (block.type !== 'tool_use' || typeof delta.partial_json !== 'string') {
          throw protocolError('EPROVIDERFORMAT', 'Anthropic stream returned an invalid tool input delta.');
        }
        block.json += delta.partial_json;
        if (block.json.length > MAX_STREAM_VALUE) {
          throw protocolError('EPROVIDERLIMIT', 'Tool arguments exceed the bridge limit.');
        }
        return outputs;
      }
      return outputs;
    }
    if (type === 'content_block_stop') {
      const block = this.blocks.get(data.index);
      if (!block) throw protocolError('EPROVIDERFORMAT', 'Anthropic stream stopped an unknown content block.');
      if (block.type === 'tool_use') this.finalizeToolBlock(data.index, block);
      block.stopped = true;
      return [];
    }
    if (type === 'message_delta') {
      const delta = data.delta;
      if (delta && typeof delta === 'object' && !Array.isArray(delta)) {
        if (typeof delta.stop_reason === 'string' && delta.stop_reason) this.stopReason = delta.stop_reason;
        else if (delta.stop_reason === null) this.stopReason = null;
      }
      if (data.usage && typeof data.usage === 'object') {
        if (Number.isSafeInteger(data.usage.input_tokens) && data.usage.input_tokens >= 0) { this.inputTokens = data.usage.input_tokens; this.usageSeen = true; }
        if (Number.isSafeInteger(data.usage.output_tokens) && data.usage.output_tokens >= 0) { this.outputTokens = data.usage.output_tokens; this.usageSeen = true; }
      }
      return [];
    }
    if (type === 'message_stop') {
      const hasToolBlocks = [...this.blocks.values()].some(block => block.type === 'tool_use');
      const stopReason = this.stopReason || (hasToolBlocks ? 'tool_use' : 'end_turn');
      if ((stopReason === 'max_tokens' || stopReason === 'refusal') && hasToolBlocks) {
        throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
      }
      for (const [index, block] of this.blocks) {
        if (block.type === 'tool_use' && !this.toolCalls.has(index)) this.finalizeToolBlock(index, block);
      }
      const calls = [...this.toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => call);
      const finishReason = mapStopReason(stopReason);
      if (finishReason !== 'SAFETY' && !this.sawVisible && !calls.length) {
        throw protocolError('EEMPTYPROVIDEROUTPUT', 'Provider returned no visible text or tool calls (empty or reasoning-only response).');
      }
      this.finished = true;
      const usage = this.usageSeen ? { input_tokens: this.inputTokens, output_tokens: this.outputTokens } : undefined;
      return [nativeResponse(calls, finishReason, usage)];
    }
    return [];
  }

  end() {
    if (!this.finished) {
      throw protocolError('EPROVIDERTRUNCATED', 'Provider stream ended before its completion event.');
    }
  }
}

module.exports = {
  ANTHROPIC_VERSION,
  DEFAULT_MAX_TOKENS,
  anthropicHeaders,
  toAnthropicRequest,
  fromAnthropicResponse,
  AnthropicStreamTranslator,
  mapStopReason,
};
