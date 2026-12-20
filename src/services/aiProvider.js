const fs = require('fs');
const db = require('../db');
const gemini = require('./gemini');
const {
  getDailyLimit,
  getUsage,
  incrementUsage,
  isProviderAvailable,
  recordError,
} = require('./providerUsage');

const PROVIDERS = ['groq', 'gemini'];

function isConfigured() {
  return PROVIDERS.some((provider) => (
    provider === 'groq' ? process.env.GROQ_API_KEY : process.env.GEMINI_API_KEY
  ));
}

function detectQuotaError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.code);
  const nestedMessage = typeof error?.error === 'string'
    ? error.error
    : error?.error?.message;
  const message = String(error?.message || nestedMessage || error || '');
  return status === 429 || error?.status === 'RESOURCE_EXHAUSTED'
    || /quota|rate[\s-]?limit|capacity/i.test(message);
}

function imageData(image) {
  if (!image) return null;
  if (typeof image.data === 'string') {
    return { data: image.data, mimeType: image.mimeType || 'image/png' };
  }
  if (typeof image.path === 'string') {
    return {
      data: fs.readFileSync(image.path).toString('base64'),
      mimeType: image.mimeType || 'image/png',
    };
  }
  throw new TypeError('Image must provide either a path or base64 data.');
}

function extractJson(text) {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) {
    throw new Error('AI did not return a JSON object.');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function callGroq({ prompt, image }) {
  if (!process.env.GROQ_API_KEY) {
    const error = new Error('Groq is not configured.');
    error.status = 503;
    throw error;
  }
  const attachedImage = imageData(image);
  const content = attachedImage
    ? [
      { type: 'text', text: prompt },
      {
        type: 'image_url',
        image_url: {
          url: `data:${attachedImage.mimeType};base64,${attachedImage.data}`,
        },
      },
    ]
    : prompt;
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: attachedImage
        ? process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b'
        : process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
      messages: [{ role: 'user', content }],
      response_format: { type: 'json_object' },
      temperature: 0.2,
    }),
  });

  if (!response.ok) {
    const error = new Error(`Groq responded with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error('Groq returned an empty response.');
  return text;
}

async function callGemini({ prompt, image }) {
  if (!process.env.GEMINI_API_KEY) {
    const error = new Error('Gemini is not configured.');
    error.status = 503;
    throw error;
  }
  if (image?.path && typeof gemini.generateOddsFromScreenshot === 'function') {
    return gemini.generateOddsFromScreenshot(image.path, image.mimeType || 'image/png');
  }
  if (typeof gemini.generatePrompt === 'function') {
    return gemini.generatePrompt(prompt, image ? imageData(image) : null);
  }
  throw new Error('Gemini prompt generation is unavailable.');
}

async function exhaustProvider(provider, tenantId) {
  const dailyLimit = await getDailyLimit(provider);
  if (dailyLimit === null) return;
  const date = new Date().toISOString().slice(0, 10);
  for (const [scope, scopedTenantId] of [['global', null], ['tenant', tenantId]]) {
    const usage = await getUsage(provider, scope, scopedTenantId, date);
    await db.prepare(
      `UPDATE provider_usage
       SET request_count = CASE WHEN request_count < ? THEN ? ELSE request_count END
       WHERE id = ?`
    ).run(dailyLimit, dailyLimit, usage.id);
  }
}

function parseProviderResult(result) {
  return typeof result === 'string' ? extractJson(result) : result;
}

async function generateOdds({ prompt, image, tenantId, userId }) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new TypeError('A non-empty prompt is required.');
  }
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) {
    throw new TypeError('A positive integer tenant ID is required.');
  }

  const providersTried = [];
  for (const provider of PROVIDERS) {
    const configured = provider === 'groq'
      ? Boolean(process.env.GROQ_API_KEY)
      : Boolean(process.env.GEMINI_API_KEY);
    if (!configured) continue;

    providersTried.push(provider);
    if (!(await isProviderAvailable(provider, 'global', null))
      || !(await isProviderAvailable(provider, 'tenant', tenantId))) {
      continue;
    }

    try {
      const rawResult = provider === 'groq'
        ? await callGroq({ prompt, image })
        : await callGemini({ prompt, image });
      await incrementUsage(provider, 'global', null);
      await incrementUsage(provider, 'tenant', tenantId);
      return { provider, result: parseProviderResult(rawResult) };
    } catch (error) {
      await recordError(provider, 'global', null, error);
      await recordError(provider, 'tenant', tenantId, error);
      if (detectQuotaError(error)) {
        await exhaustProvider(provider, tenantId);
      } else if (![400, 404].includes(Number(error?.status))) {
        throw error;
      }
    }
  }

  throw {
    error: 'All AI providers unavailable',
    providersTried,
  };
}

module.exports = {
  generateOdds,
  callGroq,
  callGemini,
  detectQuotaError,
  isConfigured,
};
