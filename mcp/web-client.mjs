#!/usr/bin/env node
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import cors from 'cors';
import Anthropic from '@anthropic-ai/sdk';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

// Load env from repo root
dotenv.config({ path: path.join(repoRoot, '.env.local') });
dotenv.config({ path: path.join(repoRoot, '.env') });

const app = express();
app.use(cors({ origin: ['http://localhost:5173', 'http://localhost:3333', 'http://127.0.0.1:5173', 'http://127.0.0.1:3333'] }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static('public'));

// This server spends the Anthropic API key on every chat request and has no
// login, so it only listens on this machine unless MCP_HOST says otherwise.
// If you expose it, put it behind something that authenticates callers.
const HOST = process.env.MCP_HOST || '127.0.0.1';

// Limits that keep one caller from running up the API bill
const MAX_MESSAGE_LENGTH = 2000;
const MAX_HISTORY_MESSAGES = 40;
const MAX_TOOL_ROUNDS = 5;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 20;

const requestLog = new Map();

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = (requestLog.get(key) || []).filter(time => now - time < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    requestLog.set(key, recent);
    return res.status(429).json({
      type: 'assistant',
      content: 'Too many messages in a short time. Please wait a few minutes and try again.',
      toolResults: []
    });
  }

  recent.push(now);
  requestLog.set(key, recent);

  // Forget callers that have gone quiet so the map cannot grow without bound
  if (requestLog.size > 1000) {
    for (const [otherKey, times] of requestLog) {
      if (times.every(time => now - time >= RATE_LIMIT_WINDOW_MS)) requestLog.delete(otherKey);
    }
  }

  next();
}

let mcpClient = null;
let isConnected = false;
let anthropic = null;

// Initialize MCP client
async function initMCP() {
  if (isConnected) return;
  
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', 'src/server.ts'],
    cwd: __dirname,
    env: process.env
  });

  mcpClient = new Client(
    {
      name: 'web-client',
      version: '1.0.0'
    },
    {
      capabilities: {}
    }
  );

  await mcpClient.connect(transport);
  isConnected = true;
  console.log('✓ Connected to MCP server');
}

// Initialize Anthropic client
function initAnthropic() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('⚠️  ANTHROPIC_API_KEY not set - AI features will be limited');
    console.warn('   Add your API key to .env.local to enable Claude AI');
    return;
  }
  anthropic = new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY,
  });
  console.log('✓ Claude AI initialized');
}

// Convert MCP tools to Claude function format
async function getMCPToolsForClaude() {
  const toolsList = await mcpClient.listTools();
  return toolsList.tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema
  }));
}

// API endpoints
app.post('/api/chat', rateLimit, async (req, res) => {
  try {
    const { message, conversationHistory = [] } = req.body ?? {};

    if (typeof message !== 'string' || message.trim().length === 0 || message.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({
        type: 'assistant',
        content: `Please send a message of up to ${MAX_MESSAGE_LENGTH} characters.`,
        toolResults: []
      });
    }
    if (!Array.isArray(conversationHistory) || conversationHistory.length > MAX_HISTORY_MESSAGES) {
      return res.status(400).json({
        type: 'assistant',
        content: 'This conversation is too long. Please start a new chat.',
        toolResults: []
      });
    }

    if (!isConnected) {
      await initMCP();
    }

    if (!anthropic) {
      // Fallback to simple pattern matching if no API key
      return res.json({
        type: 'assistant',
        content: '⚠️ AI features require ANTHROPIC_API_KEY environment variable. Add it to .env.local to enable Claude AI.\n\nFor now, try these commands:\n- "show products"\n- "view cart"\n- "get categories"',
        toolResults: []
      });
    }

    // Get available MCP tools
    const tools = await getMCPToolsForClaude();

    // Build conversation history for Claude
    const messages = [
      ...conversationHistory,
      { role: 'user', content: message }
    ];

    // Call Claude with function calling
    let response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: `You are a helpful shopping assistant for Woolwitch, a handmade crochet goods store.

IMPORTANT STYLING RULES:
- Keep responses VERY brief (1-2 sentences maximum)
- The visual product cards will display all the details - don't repeat them
- Use natural, conversational language without emojis
- When showing products, just say something simple like "Here are our available products" or "I found these items for you"
- For cart operations, briefly confirm the action (e.g., "Added to cart" or "Here's your cart")
- Don't list out product details - the cards show everything

TECHNICAL NOTES:
- Prices from tools are in USD ($) - they're already correct, no conversion needed
- Use tools to get real data from the database
- Delivery is £3.50 for orders under £50`,
      messages,
      tools
    });

    let finalResponse = '';
    let toolResults = [];

    // Handle tool calls
    let toolRounds = 0;
    while (response.stop_reason === 'tool_use' && toolRounds < MAX_TOOL_ROUNDS) {
      toolRounds++;
      const toolUse = response.content.find(block => block.type === 'tool_use');
      
      if (!toolUse) break;

      console.log(`🔧 Claude calling tool: ${toolUse.name}`, toolUse.input);

      // Execute the MCP tool
      const result = await mcpClient.callTool({
        name: toolUse.name,
        arguments: toolUse.input
      });

      const content = result.content[0];
      
      // Extract adaptive card if present
      let adaptiveCard = null;
      if (content.text.includes('```json')) {
        const cardJson = content.text.split('```json\n')[1]?.split('\n```')[0];
        if (cardJson) {
          try {
            adaptiveCard = JSON.parse(cardJson);
          } catch (e) {
            console.error('Failed to parse adaptive card:', e);
          }
        }
      }

      toolResults.push({
        tool: toolUse.name,
        toolInput: toolUse.input,
        adaptiveCard
      });

      // Continue conversation with tool result
      messages.push({ role: 'assistant', content: response.content });
      messages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: content.text
        }]
      });

      response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 1024,
        system: `You are a helpful shopping assistant for Woolwitch, a handmade crochet goods store.

IMPORTANT STYLING RULES:
- Keep responses VERY brief (1-2 sentences maximum)
- The visual product cards will display all the details - don't repeat them
- Use natural, conversational language without emojis
- When showing products, just say something simple like "Here are our available products" or "I found these items for you"
- For cart operations, briefly confirm the action (e.g., "Added to cart" or "Here's your cart")
- Don't list out product details - the cards show everything

TECHNICAL NOTES:
- Prices from tools are in USD ($) - they're already correct, no conversion needed
- Use tools to get real data from the database
- Delivery is £3.50 for orders under £50`,
        messages,
        tools
      });
    }

    // Extract final text response
    const textBlock = response.content.find(block => block.type === 'text');
    if (textBlock) {
      finalResponse = textBlock.text;
    }

    res.json({
      type: 'assistant',
      content: finalResponse,
      toolResults,
      conversationHistory: messages
    });

  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ 
      type: 'assistant',
      content: 'Sorry, something went wrong. Please try again.',
      toolResults: []
    });
  }
});

app.get('/api/tools', async (req, res) => {
  try {
    if (!isConnected) {
      await initMCP();
    }
    const toolsList = await mcpClient.listTools();
    res.json(toolsList.tools);
  } catch (error) {
    console.error('Error listing tools:', error);
    res.status(500).json({ error: 'Could not list tools' });
  }
});

const PORT = 3333;
app.listen(PORT, HOST, async () => {
  console.log(`\n🧶 Woolwitch MCP AI Chat running at:`);
  console.log(`   http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
    console.warn('⚠️  Listening beyond this machine with no authentication. Anyone who can reach this port can spend the Anthropic API key.');
  }
  await initMCP();
  initAnthropic();
  console.log(`\nOpen this URL in your browser to start chatting!\n`);
});
